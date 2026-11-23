import {
  DEVICE_STATUS,
  SSE_EVENTS,
  TRACE_MODES,
  normalizeLayout,
  normalizeWarnings,
  sameWarnings,
  normalizeControl,
  sameControl,
} from '@soundbase/plugin-contract';
import { HttpError } from './httpUtil.js';
import { SpectrumAnalyzerSession } from './spectrumAnalyzerSession.js';
import { MonitoringSession } from './monitoringSession.js';

export const ENUMERATION_WINDOW_MS = 60_000;
export const DISCOVERY_POLL_MS = 1_000;

const stableStringify = (value) => {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
};

const isSupported = (v) => v === true || v === 'conditional';

/**
 * Which adapters a product needs, read off its manifest capabilities:
 * `spectrumAnalyzer` is the SpectrumAnalyzer module; every other capability
 * id is ChannelMonitoring. A product that declares no capabilities at all
 * (early manifests) is treated as a spectrum analyzer, which is what every
 * such product was.
 */
export function adapterRolesFor(product) {
  const caps = product?.capabilities;
  if (!caps || typeof caps !== 'object') return { sa: true, monitoring: false };
  const sa = isSupported(caps.spectrumAnalyzer);
  const monitoring = Object.entries(caps).some(
    ([id, v]) => id !== 'spectrumAnalyzer' && isSupported(v)
  );
  if (!sa && !monitoring) return { sa: true, monitoring: false };
  return { sa, monitoring };
}

const notSupported = (module) =>
  new HttpError(
    501,
    'module_not_supported',
    `This plugin does not implement the ${module} module`
  );

// host-added device instances plus whatever the plugin discovers on its own
export class DeviceRegistry {
  constructor({
    plugin,
    manifest,
    events,
    log,
    onDroppedPatch,
    onDroppedLayoutNode,
  }) {
    this.plugin = plugin;
    this.manifest = manifest;
    this.events = events;
    this.log = log;
    this.onDroppedPatch = onDroppedPatch;
    this.onDroppedLayoutNode = onDroppedLayoutNode;
    this.devices = new Map();
    // ids of the deviceConfigFields the manifest marks ephemeral, lazily read
    this.ephemeralKeys = null;
    this.autoId = 0;
    this.windowUntil = 0;
    this.pollTimer = null;
    this.pollInFlight = null;
    this.closed = false;
  }

  hasSpectrumAnalyzerModule() {
    return typeof this.plugin.createSpectrumAnalyzerAdapter === 'function';
  }

  hasMonitoringModule() {
    return typeof this.plugin.createMonitoringAdapter === 'function';
  }

  list() {
    return [...this.devices.values()].map((entry) => this.summarize(entry));
  }

  /**
   * The name a device row carries. A name the host gave always wins. A row
   * the plugin only discovered keeps discovery's name, which the next poll
   * refreshes. Anything else is named by the hardware once an adapter has
   * opened it and reported `identity.name`; until then it keeps what it was
   * created with — discovery's last name, or the product's display name.
   */
  nameOf(entry) {
    if (entry.namedByHost || entry.discovered) return entry.name;
    const reported = entry.identity?.name;
    return typeof reported === 'string' && reported.trim()
      ? reported.trim()
      : entry.name;
  }

  summarize(entry) {
    const summary = {
      id: entry.id,
      name: this.nameOf(entry),
      product: entry.product,
      status: this.statusOf(entry),
      discovered: entry.discovered,
    };
    if (entry.transport) summary.transport = entry.transport;
    if (entry.capabilities) summary.capabilities = entry.capabilities;
    if (typeof entry.channelCount === 'number')
      summary.channelCount = entry.channelCount;
    if (entry.layout) summary.layout = entry.layout;
    if (entry.properties) summary.properties = entry.properties;
    if (entry.control) summary.control = entry.control;
    return summary;
  }

  require(id) {
    const entry = this.devices.get(id);
    if (!entry) throw new HttpError(404, 'unknown_device', `No device ${id}`);
    return entry;
  }

  productFor(deviceTypeId) {
    return (this.manifest.products || []).find(
      (p) => p.deviceTypeId === deviceTypeId
    );
  }

  /**
   * The config keys the manifest marks `ephemeral`: values the host collects
   * once and never stores (a pairing code).
   *
   * @returns {Set<string>}
   */
  ephemeralConfigKeys() {
    if (!this.ephemeralKeys) {
      const fields = this.manifest.deviceConfigFields;
      this.ephemeralKeys = new Set(
        (Array.isArray(fields) ? fields : [])
          .filter((field) => field?.ephemeral === true && field.id)
          .map((field) => field.id)
      );
    }
    return this.ephemeralKeys;
  }

  /**
   * Is a re-add the same device, or a different one under the same id?
   *
   * Two configs are the same device when every *stored* field agrees. The
   * host cannot re-send an ephemeral value — that is the point of the flag —
   * so the copy it sends on every later connect and start is the one it
   * persisted, missing the code that paired the device. Comparing that copy
   * byte for byte would make each start look like a different device, close
   * the one that is pairing (or has just paired) and reopen it without the
   * code. Any ephemeral value is a different device, even one equal to the
   * value the entry already holds: the host only ever sends one when the user
   * has just typed it, and a code re-entered after a revoke (a permanent code
   * does not change) must reach a fresh adapter, which is how the plugin tells
   * it from the entry quietly reopening with the code it already used.
   */
  sameDeviceConfig(existing = {}, incoming = {}) {
    const ephemeral = this.ephemeralConfigKeys();
    const stored = (config) => {
      if (!ephemeral.size) return config;
      const out = {};
      for (const [key, value] of Object.entries(config || {}))
        if (!ephemeral.has(key)) out[key] = value;
      return out;
    };
    if (stableStringify(stored(existing)) !== stableStringify(stored(incoming)))
      return false;
    for (const key of ephemeral) {
      if (incoming?.[key] !== undefined) return false;
    }
    return true;
  }

  productDeclared(product) {
    return Boolean(this.productFor(product));
  }

  defaultName(product) {
    const declared = this.productFor(product);
    return declared?.model?.displayName || declared?.model?.name || product;
  }

  async add({ id, product, name, config }) {
    if (typeof product !== 'string' || !product) {
      throw new HttpError(400, 'bad_request', 'product is required');
    }
    if (!this.productDeclared(product)) {
      throw new HttpError(
        400,
        'unknown_product',
        `${product} is not declared in the manifest`
      );
    }
    const deviceId =
      typeof id === 'string' && id ? id : `dev:${(this.autoId += 1)}`;
    const deviceConfig = config && typeof config === 'object' ? config : {};
    const existing = this.devices.get(deviceId);
    if (existing) {
      const sameConfig =
        existing.product === product &&
        this.sameDeviceConfig(existing.config, deviceConfig);
      if (sameConfig) {
        // adding a device the plugin had only discovered makes the host its owner
        const takeover = existing.discovered;
        existing.discovered = false;
        if (name) {
          existing.name = name;
          existing.namedByHost = true;
        }
        // a monitoring device is opened as soon as the host owns it: its
        // state is the point, and nothing else will ask for it. A device that
        // is not open is opened too, so a re-add still reports a failed
        // transport the way a first add does.
        if (takeover || !(existing.adapter || existing.monitoringAdapter))
          this.ensureOpen(existing).catch(() => {});
        return { device: this.summarize(existing), created: takeover };
      }
      await this.remove(deviceId);
    }
    const entry = this.createEntry({
      id: deviceId,
      product,
      name: name || this.defaultName(product),
      namedByHost: Boolean(name),
      config: deviceConfig,
      discovered: false,
    });
    this.devices.set(deviceId, entry);
    // the keys only: an ephemeral value is a pairing code and never logged
    this.log(
      'info',
      `[${deviceId}] added (${product}) with config ${
        Object.keys(deviceConfig).sort().join(', ') || '(none)'
      }`
    );
    this.events.emit(SSE_EVENTS.DEVICE_ADDED, {
      device: this.summarize(entry),
    });
    // opening eagerly so the reported status reflects a failed transport
    this.ensureOpen(entry).catch(() => {});
    return { device: this.summarize(entry), created: !existing };
  }

  createEntry({
    id,
    product,
    name,
    namedByHost = false,
    config,
    discovered,
    transport,
  }) {
    const entry = {
      id,
      product,
      name,
      namedByHost,
      config,
      discovered,
      transport,
      status: { status: DEVICE_STATUS.DISCONNECTED },
      warnings: [],
      // who controls a device several clients share (core 1.4), as its
      // adapter last reported; null for one only this client reaches
      control: null,
      // the SpectrumAnalyzer adapter; `monitoringAdapter` is the other one
      adapter: null,
      monitoringAdapter: null,
      openPromise: null,
      capabilities: null,
      identity: null,
      channelCount: null,
      layout: null,
      properties: null,
      sa: null,
      monitoring: null,
    };
    const log = (level, message) => this.log(level, `[${id}] ${message}`);
    entry.sa = new SpectrumAnalyzerSession({
      ensureAdapter: () => this.ensureSaAdapter(entry),
      log,
    });
    entry.monitoring = new MonitoringSession({
      deviceId: id,
      manifest: this.manifest,
      events: this.events,
      log,
      onDrop: (drop) => this.onDroppedPatch?.(drop),
    });
    return entry;
  }

  /** The Status object the wire carries: status, message, and warnings if any. */
  statusOf(entry) {
    return entry.warnings.length
      ? { ...entry.status, warnings: entry.warnings }
      : entry.status;
  }

  setStatus(entry, status, message) {
    entry.status = message ? { status, message } : { status };
    this.emitStatus(entry);
  }

  /**
   * What an adapter reports through `onWarnings`: the complete current set for
   * that device. Reports from an adapter that is no longer the entry's — one
   * that died and was replaced — are ignored, so a late report cannot resurrect
   * a condition the new adapter never saw. Nothing is emitted unless the set
   * actually changed; adapters tend to report on a timer.
   *
   * With two adapters on one device, each owns the warnings it reported; the
   * device carries the union.
   */
  setWarnings(entry, adapter, warnings) {
    const isCurrent =
      entry.adapter === adapter || entry.monitoringAdapter === adapter;
    if (!isCurrent && entry.openPromise === null) return;
    entry.warningsByAdapter ??= new Map();
    entry.warningsByAdapter.set(adapter, normalizeWarnings(warnings));
    const next = normalizeWarnings(
      [...entry.warningsByAdapter.values()].flat()
    );
    if (sameWarnings(next, entry.warnings)) return;
    entry.warnings = next;
    this.emitStatus(entry);
  }

  /**
   * What an adapter reports through `onControl`: who controls the device now.
   * As with warnings, a report from an adapter that is no longer the entry's
   * is ignored and an unchanged one is not emitted.
   */
  setControl(entry, adapter, control) {
    const isCurrent = entry.adapter === adapter;
    if (!isCurrent && entry.openPromise === null) return;
    const next = normalizeControl(control);
    if (sameControl(next, entry.control)) return;
    entry.control = next;
    this.emitStatus(entry);
  }

  emitStatus(entry) {
    this.events.emit(SSE_EVENTS.DEVICE_STATUS, {
      deviceId: entry.id,
      status: this.statusOf(entry),
      device: this.summarize(entry),
    });
  }

  /** Opens whatever adapters the product needs; resolves once all are up. */
  async ensureOpen(entry) {
    if (entry.adapter || entry.monitoringAdapter) return entry;
    if (!entry.openPromise) {
      entry.openPromise = this.openAdapters(entry).catch((err) => {
        // a failed open is not sticky: the next request tries again
        entry.openPromise = null;
        throw err;
      });
    }
    return entry.openPromise;
  }

  async ensureSaAdapter(entry) {
    await this.ensureOpen(entry);
    if (!entry.adapter) throw notSupported('SpectrumAnalyzer');
    return entry.adapter;
  }

  async ensureMonitoringAdapter(entry) {
    await this.ensureOpen(entry);
    if (!entry.monitoringAdapter) throw notSupported('ChannelMonitoring');
    return entry.monitoringAdapter;
  }

  // kept for callers that predate the second module
  ensureAdapter(entry) {
    return this.ensureSaAdapter(entry);
  }

  async openAdapters(entry) {
    const product = this.productFor(entry.product);
    const roles = adapterRolesFor(product);
    this.setStatus(entry, DEVICE_STATUS.CONNECTING);
    const device = {
      id: entry.id,
      product: entry.product,
      config: entry.config,
    };
    const opened = [];
    try {
      // a product that needs a module the plugin lacks fails to open,
      // visibly: the status says which module, and the route says 501
      if (roles.sa && !this.hasSpectrumAnalyzerModule()) {
        throw notSupported('SpectrumAnalyzer');
      }
      if (roles.monitoring && !this.hasMonitoringModule()) {
        throw notSupported('ChannelMonitoring');
      }
      entry.warnings = [];
      entry.warningsByAdapter = new Map();
      if (roles.sa) {
        const adapter = this.plugin.createSpectrumAnalyzerAdapter(device);
        if (!adapter || typeof adapter.open !== 'function') {
          throw new Error(
            'createSpectrumAnalyzerAdapter did not return an adapter'
          );
        }
        this.wireAdapter(entry, adapter);
        const info = (await adapter.open()) || {};
        opened.push(adapter);
        entry.adapter = adapter;
        entry.identity = info.identity || entry.identity || null;
        entry.capabilities = {
          ...info.capabilities,
          traceModes: [...TRACE_MODES],
        };
      }
      if (roles.monitoring) {
        const adapter = this.plugin.createMonitoringAdapter(device);
        if (!adapter || typeof adapter.open !== 'function') {
          throw new Error('createMonitoringAdapter did not return an adapter');
        }
        this.wireAdapter(entry, adapter);
        // onState is live before open() returns, so an adapter may report
        // the state it learns while connecting
        entry.monitoring.attach(adapter);
        const info = (await adapter.open()) || {};
        opened.push(adapter);
        entry.monitoringAdapter = adapter;
        entry.identity = info.identity || entry.identity || null;
        this.applyMonitoringInfo(entry, product, info);
      }
      this.setStatus(entry, DEVICE_STATUS.OK);
      this.ensurePolling();
      return entry;
    } catch (err) {
      entry.adapter = null;
      entry.monitoringAdapter = null;
      entry.monitoring.detach();
      for (const adapter of opened)
        Promise.resolve(adapter.close?.()).catch(() => {});
      this.setStatus(entry, DEVICE_STATUS.FAILED, String(err?.message || err));
      throw err;
    }
  }

  wireAdapter(entry, adapter) {
    adapter.onFatal = (err) => this.handleFatal(entry, err);
    adapter.onWarnings = (warnings) =>
      this.setWarnings(entry, adapter, warnings);
    // SpectrumAnalyzer 1.1: who controls a shared device, and a configuration
    // someone else put on it
    adapter.onControl = (control) => this.setControl(entry, adapter, control);
    adapter.onEffectiveConfig = (applied) => {
      if (entry.adapter === adapter) entry.sa.adoptEffective(applied);
    };
  }

  /**
   * What a monitoring adapter's `open()` reported, made into what the device
   * summary carries: the runtime channel count over the product's, the
   * replacement layout over the manifest's, and the property descriptors.
   * Layouts are normalised here so the host never sees a node the contract
   * does not define; a dropped node is logged, as a dropped patch is.
   */
  applyMonitoringInfo(entry, product, info) {
    const count = info.channelCount ?? product?.traits?.channelCount;
    entry.channelCount = Number.isInteger(count) && count >= 0 ? count : null;
    const rawLayout = info.layout ?? product?.layout ?? null;
    entry.layout = rawLayout
      ? normalizeLayout(rawLayout, {
          onDrop: (reason) => {
            this.log('warn', `[${entry.id}] layout node dropped: ${reason}`);
            this.onDroppedLayoutNode?.({ deviceId: entry.id, reason });
          },
        })
      : null;
    entry.properties = Array.isArray(info.properties)
      ? info.properties.filter(
          (p) => p && typeof p === 'object' && typeof p.id === 'string'
        )
      : null;
  }

  handleFatal(entry, err) {
    this.log(
      'error',
      `[${entry.id}] adapter reported a fatal error: ${err?.message || err}`
    );
    const adapters = [entry.adapter, entry.monitoringAdapter].filter(Boolean);
    entry.adapter = null;
    entry.monitoringAdapter = null;
    entry.openPromise = null;
    entry.sa.sweeping = false;
    entry.monitoring.detach();
    // the conditions belonged to the transport that just died
    entry.warnings = [];
    entry.warningsByAdapter = new Map();
    entry.control = null;
    this.setStatus(entry, DEVICE_STATUS.FAILED, String(err?.message || err));
    for (const adapter of adapters)
      Promise.resolve(adapter.close?.()).catch(() => {});
  }

  async closeEntry(entry) {
    await entry.sa.shutdown();
    entry.monitoring.shutdown();
    const adapters = [entry.adapter, entry.monitoringAdapter].filter(Boolean);
    entry.adapter = null;
    entry.monitoringAdapter = null;
    entry.openPromise = null;
    entry.warnings = [];
    entry.control = null;
    for (const adapter of adapters) {
      try {
        await adapter.close?.();
      } catch (err) {
        this.log('warn', `[${entry.id}] close failed: ${err?.message || err}`);
      }
    }
  }

  async remove(id) {
    const entry = this.devices.get(id);
    if (!entry) return false;
    this.devices.delete(id);
    await this.closeEntry(entry);
    this.events.emit(SSE_EVENTS.DEVICE_REMOVED, { deviceId: id });
    return true;
  }

  async removeHostAdded() {
    const ids = [...this.devices.values()]
      .filter((e) => !e.discovered)
      .map((e) => e.id);
    for (const id of ids) await this.remove(id);
  }

  // --- discovery -----------------------------------------------------------

  noteEnumerationInterest() {
    this.windowUntil = Date.now() + ENUMERATION_WINDOW_MS;
    this.ensurePolling();
  }

  enumerationWindowOpen() {
    if (Date.now() < this.windowUntil) return true;
    return [...this.devices.values()].some(
      (entry) => entry.adapter || entry.monitoringAdapter
    );
  }

  ensurePolling() {
    if (this.pollTimer || this.closed) return;
    if (typeof this.plugin.discoverDevices !== 'function') return;
    this.pollTimer = setInterval(() => {
      if (!this.enumerationWindowOpen()) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
        return;
      }
      this.pollDiscovery().catch(() => {});
    }, DISCOVERY_POLL_MS);
    this.pollTimer.unref?.();
  }

  async pollDiscovery() {
    if (typeof this.plugin.discoverDevices !== 'function') return;
    if (this.pollInFlight) return this.pollInFlight;
    this.pollInFlight = this.runDiscovery().finally(() => {
      this.pollInFlight = null;
    });
    return this.pollInFlight;
  }

  async runDiscovery() {
    let found;
    try {
      found = await this.plugin.discoverDevices();
    } catch (err) {
      this.log('warn', `discoverDevices failed: ${err?.message || err}`);
      return;
    }
    if (!Array.isArray(found)) return;
    const seen = new Set();
    for (const raw of found) {
      if (!raw || typeof raw.id !== 'string' || !raw.id) continue;
      seen.add(raw.id);
      const existing = this.devices.get(raw.id);
      if (existing) {
        // a host-added device with the same id owns the record
        if (!existing.discovered) continue;
        existing.name = raw.name || existing.name;
        existing.transport = raw.transport || existing.transport;
        continue;
      }
      if (raw.product && !this.productDeclared(raw.product)) {
        this.log(
          'warn',
          `discovered device ${raw.id} names undeclared product ${raw.product}`
        );
        continue;
      }
      const entry = this.createEntry({
        id: raw.id,
        product: raw.product,
        name: raw.name || this.defaultName(raw.product),
        config: raw.config && typeof raw.config === 'object' ? raw.config : {},
        discovered: true,
        transport: raw.transport,
      });
      this.devices.set(entry.id, entry);
      this.events.emit(SSE_EVENTS.DEVICE_ADDED, {
        device: this.summarize(entry),
      });
    }
    const gone = [...this.devices.values()].filter(
      (entry) =>
        entry.discovered &&
        !entry.adapter &&
        !entry.monitoringAdapter &&
        !seen.has(entry.id)
    );
    for (const entry of gone) await this.remove(entry.id);
  }

  async shutdown() {
    this.closed = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    for (const entry of [...this.devices.values()])
      await this.closeEntry(entry);
    this.devices.clear();
  }
}
