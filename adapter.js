// SoundBase adapter for Siglent spectrum analyzers: SHA850A, SHA860A,
// SSA5000A, SSA3000X, SSA3000X Plus, SSA3000X-R and SVA1000X. The model list
// lives in driver/sha850a.js (MODELS).
//
// This file knows the SoundBase contract: what open() must report, how
// applyConfig() echoes, what a trace looks like. driver/sha850a.js knows the
// instrument. Nothing here touches the wire directly.
//
// The analyzer is addressed by IP. Users either list addresses in the plugin
// settings, so discovery finds the units that answer, or add a unit by address
// from the device picker.

import {
  SHA850A,
  probe,
  maxFrequencyFor,
  MODELS,
  modelInfo,
  isSupportedModel,
  CONNECTIONS,
  MIN_FREQUENCY_HZ,
  DETECTORS,
  SWEEP_RULES,
} from './driver/sha850a.js';
import { listNics, broadcastPortmap, scanPortmap, identify } from './driver/discovery.js';

/**
 * One product for every supported analyzer. SoundBase offers an "(by
 * address)" entry per declared product, so a product per model put 18 of them
 * in the live scan list. Which model a unit is comes from the unit itself, on
 * connect, and its limits with it.
 */
export const PRODUCT = 'plugin:siglent-sha-sva-ssa/siglent';
/** model name -> product, kept for callers that look a model up */
export const PRODUCTS = Object.freeze(
  Object.fromEntries(Object.values(MODELS).map((m) => [m.name, PRODUCT]))
);
const productFor = (model) => (modelInfo(model) ? PRODUCT : undefined);
// names from when each model was its own product; all the same product now
export const PRODUCT_SHA851A = PRODUCT;
export const PRODUCT_SHA861A = PRODUCT;
export const PRODUCT_SHA862A = PRODUCT;
export const PRODUCT_SVA1015X = PRODUCT;
export const PRODUCT_SVA1032X = PRODUCT;
export const PRODUCT_SVA1075X = PRODUCT;

/** Above this, a live view is not live; tell the user why. */
const SLOW_SWEEP_WARNING_MS = 10_000;

/** Used until SoundBase sets a reference level of its own. */
const DEFAULT_REF_LEVEL_DBM = -20;

const DEFAULT_POINT_COUNT = 1001;

/** What the plugin adds on top of the instrument's own sweep time. */
const SWEEP_OVERHEAD_MS = 400;
/** Never ask for the trace more often than this, however fast the sweep. */
const MIN_TRACE_INTERVAL_MS = 100;
// Seen on a real SVA1015X: asking for the trace restarts the sweep in
// progress, and a sweep really takes longer than the sweep time the analyzer
// reports. Read every 58 ms, a 146 MHz span finished only about half its
// sweeps and anything over about 150 MHz never finished one: the trace froze
// on the analyzer's own screen as well as in SoundBase. So the first reading
// interval allows the reported sweep time this many times over, and from
// there the pace follows what comes back: a trace identical to the one before
// means the sweep was cut short, and the gap is widened.
const SWEEP_TIME_MARGIN = 2.5;
const PACE_BACKOFF = 1.5;
/** After widening, never come back closer than this much above the gap that was too short. */
const PACE_FLOOR_MARGIN = 1.25;
/** Fresh traces in a row before the gap is cautiously narrowed again. */
const PACE_STEADY_READS = 20;
const PACE_NARROW = 0.9;
const MAX_TRACE_INTERVAL_MS = 3_000;
/** How long an identical request is answered without re-sending it to the analyzer. */
const REPEAT_WINDOW_MS = 30_000;
/** How often the trace-timing line is written while scanning. */
const TRACE_REPORT_MS = 10_000;
const newTraceStats = (now) => ({
  since: now,
  lastAt: 0,
  count: 0,
  readMs: 0,
  maxReadMs: 0,
  maxGapMs: 0,
  maxWaitedMs: 0,
  identical: 0,
  updated: 0,
  freshShare: 0,
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A spread of settings the attenuator can actually take: 2 dB steps on the SHA, 1 dB on the SVA. */
const attenuationChoices = (profile) => [
  { id: 'auto', label: 'Auto' },
  ...(profile.attenuationStepDb === 1
    ? [0, 5, 10, 15, 20, 30, 40, 50]
    : [0, 6, 10, 16, 20, 30, 40, 50]
  ).map((db) => ({ id: String(db), label: `${db} dB` })),
];

const DETECTOR_CHOICES = [
  { id: 'POS', label: 'Pos Peak' },
  { id: 'NEG', label: 'Neg Peak' },
  { id: 'SAMP', label: 'Sample' },
  { id: 'NORM', label: 'Normal' },
  { id: 'AVER', label: 'Average' },
];
const vbwChoices = (profile) => [
  { id: 'auto', label: 'Auto' },
  ...profile.vbwHz.map((hz) => ({
    id: String(hz),
    label: hz >= 1e6 ? `${hz / 1e6} MHz` : hz >= 1e3 ? `${hz / 1e3} kHz` : `${hz} Hz`,
  })),
];

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

// -- finding analyzers ---------------------------------------------------------
//
// SoundBase calls discoverDevices about once a second while it is listing
// devices, and keeps calling for as long as any device is open. So the network
// is only asked every DISCOVERY_REFRESH_MS; every call in between is answered
// from what the last round found. Two sources feed the list:
//   - the addresses typed into the plugin's settings, probed directly;
//   - unless switched off, a VXI-11 broadcast on each network interface, with
//     a knock on each address of the interface's /24 as the fallback when the
//     broadcast finds nothing (see driver/discovery.js).
// An analyzer this plugin has open is never probed: a second connection asking
// questions is not something to do to an instrument in the middle of a scan.

const DISCOVERY_REFRESH_MS = 15_000;
/** how long after a scan stops the analyzer gets its own settings back */
export const IDLE_RESTORE_MS = 10_000;
let idleRestoreMs = IDLE_RESTORE_MS;
/** Tests only: shorten the wait before a stopped analyzer is given back. */
export const setIdleRestoreMsForTests = (ms) => {
  idleRestoreMs = ms ?? IDLE_RESTORE_MS;
};
/** How long an answer to "who is at this address?" is trusted. */
const IDENTITY_TTL_MS = 5 * 60_000;
const NOT_OURS_TTL_MS = 60_000;
/** The /24 knock is the noisy part: not more often than this. */
const SCAN_EVERY_MS = 60_000;
/** Rounds an analyzer may miss the broadcast before it leaves the list. */
const MISSES_ALLOWED = 2;

/** hosts with an analyzer open in this plugin -> how many adapters hold it */
const busyHosts = new Map();
const markBusy = (host, delta) => {
  const count = (busyHosts.get(host) ?? 0) + delta;
  if (count > 0) busyHosts.set(host, count);
  else busyHosts.delete(host);
};

const newFinder = () => ({
  key: null,
  devices: [],
  refreshedAt: 0,
  running: null,
  identities: new Map(), // host -> { at, identity | null }
  found: new Map(), // host -> { device, misses } from the network, not typed in
  lastScanAt: 0,
});
let finder = newFinder();
/** Where to look. Tests point this at a loopback stand-in; SIGLENT_DISCOVERY=off looks nowhere. */
let discoveryNetwork = { nics: null, portmapPort: undefined, refreshMs: DISCOVERY_REFRESH_MS };

/** For tests: `{ nics, portmapPort, refreshMs }`, or nothing to restore the real network. */
export function setDiscoveryNetworkForTests(options = null) {
  discoveryNetwork = { nics: null, portmapPort: undefined, refreshMs: DISCOVERY_REFRESH_MS, ...(options ?? {}) };
  finder = newFinder();
}

// SIGLENT_DISCOVERY=off is for tests and CI, which must not go knocking on
// whatever network the machine happens to be on. A stand-in network set by a
// test is used regardless.
const autoDiscoveryOn = (pluginConfig) =>
  (discoveryNetwork.nics !== null || process.env.SIGLENT_DISCOVERY !== 'off') &&
  ![false, 'false', 'off'].includes(pluginConfig?.autoDiscover);

const describe = (identity, host, port, kind) => ({
  id: deviceId(host, port),
  name: `${identity.model} ${identity.serial ?? ''} (${host})`.replace('  ', ' '),
  product: productFor(identity.model),
  transport: { kind, host, ...(port ? { port } : {}) },
});

export async function discoverDevices(pluginConfig = {}) {
  const key = stableKey({ addresses: pluginConfig.addresses ?? '', auto: autoDiscoveryOn(pluginConfig) });
  if (finder.key !== key) {
    finder = newFinder();
    finder.key = key;
  }
  const state = finder;
  const due = Date.now() - state.refreshedAt >= discoveryNetwork.refreshMs;
  if (!state.running && due) {
    state.running = refreshDevices(state, pluginConfig)
      .catch((err) => console.log(`[discovery] ${err?.message ?? err}`))
      .finally(() => {
        state.running = null;
      });
  }
  // only the very first look is waited for; after that the list is always to hand
  if (state.refreshedAt === 0 && state.running) await state.running;
  return state.devices;
}

async function refreshDevices(state, pluginConfig) {
  // -- addresses typed into the settings
  const typed = parseAddresses(pluginConfig.addresses);
  const typedDevices = await Promise.all(
    typed.map(async ({ host, port }) => {
      const cacheKey = `${host}:${port ?? ''}`;
      const cached = state.identities.get(cacheKey);
      const fresh = cached && Date.now() - cached.at < (cached.identity ? IDENTITY_TTL_MS : discoveryNetwork.refreshMs);
      let entry = cached;
      if (!busyHosts.has(host) && !fresh) {
        const identity = await probe({ host, port });
        entry = { at: Date.now(), identity: identity && isSupportedModel(identity.model) ? identity : null };
        state.identities.set(cacheKey, entry);
      }
      return entry?.identity ? describe(entry.identity, host, port, entry.identity.transport) : null;
    })
  );
  const typedHosts = new Set(typed.map((t) => t.host));

  // -- the network
  const auto = autoDiscoveryOn(pluginConfig);
  const nics = auto ? (discoveryNetwork.nics ?? listNics()) : [];
  const answered = new Map(); // host -> { port, nic }
  await Promise.all(
    nics.map(async (nic) => {
      const found = await broadcastPortmap(nic, { portmapPort: discoveryNetwork.portmapPort });
      for (const [host, port] of found) if (!answered.has(host)) answered.set(host, { port, nic });
    })
  );
  await takeAnswers(state, answered, typedHosts);

  const publish = () => {
    const fromNetwork = [...state.found.values()].map((f) => f.device);
    state.devices = [...typedDevices.filter(Boolean), ...fromNetwork];
  };
  publish();
  state.refreshedAt = Date.now();

  // -- the fallback, when a broadcast gets nowhere: knock on each address of
  // the /24. Done after the list above is published, so nobody waits on it.
  if (auto && nics.length && state.found.size === 0 && Date.now() - state.lastScanAt >= SCAN_EVERY_MS) {
    state.lastScanAt = Date.now();
    const knocked = new Map();
    await Promise.all(
      nics.map(async (nic) => {
        for (const host of await scanPortmap(nic, { portmapPort: discoveryNetwork.portmapPort })) {
          if (!knocked.has(host)) knocked.set(host, { port: undefined, nic });
        }
      })
    );
    if (knocked.size) {
      await takeAnswers(state, knocked, typedHosts);
      publish();
    }
  }
}

/** Work out which of the addresses that answered are ours, and keep the list of found analyzers current. */
async function takeAnswers(state, answered, typedHosts) {
  await Promise.all(
    [...answered].map(async ([host, { port, nic }]) => {
      if (typedHosts.has(host)) return; // listed under its typed address already
      if (busyHosts.has(host)) return; // open here: leave it be, and leave it listed
      const cached = state.identities.get(host);
      const ttl = cached?.identity ? IDENTITY_TTL_MS : NOT_OURS_TTL_MS;
      let entry = cached && Date.now() - cached.at < ttl ? cached : null;
      if (!entry) {
        const identity = await identify(host, { port, localAddress: nic.address });
        entry = { at: Date.now(), identity: identity && isSupportedModel(identity.model) ? identity : null };
        state.identities.set(host, entry);
      }
      if (entry.identity) {
        const known = state.found.has(host);
        state.found.set(host, { device: describe(entry.identity, host, null, 'vxi11'), misses: 0 });
        if (!known) console.log(`[discovery] found ${entry.identity.model} at ${host}`);
      }
    })
  );
  // an analyzer that has stopped answering leaves the list after a couple of rounds
  for (const [host, entry] of state.found) {
    if (answered.has(host) || busyHosts.has(host)) {
      entry.misses = 0;
    } else if ((entry.misses += 1) > MISSES_ALLOWED) {
      state.found.delete(host);
      state.identities.delete(host);
    }
  }
}

export function createSpectrumAnalyzerAdapter(device, pluginConfig) {
  return new SHA850AAdapter(device, pluginConfig);
}

class SHA850AAdapter {
  constructor(device) {
    const { host, port, connection } = addressOf(device);
    this.deviceProduct = device?.product;
    this.host = host;
    this.port = port;
    this.connection = connection;
    this.instrument = null;
    this.preampRefused = false;
    this.effective = null;
    this.sweepTimeMs = 0;
    this.traceNotBefore = 0;
    /** every request known to produce the present settings, and when one was last really applied */
    this.sameResult = new Set();
    this.resultKey = null;
    this.appliedAt = 0;
    this.repeatsSkipped = 0;
    this.requestLogged = null;
    /** running score of the traces read, reported every TRACE_REPORT_MS */
    this.traceStats = null;
    this.previousTrace = null;
    /** the gap between trace reads right now, and the least it may narrow to */
    this.readIntervalMs = MIN_TRACE_INTERVAL_MS;
    this.readFloorMs = MIN_TRACE_INTERVAL_MS;
    this.freshRun = 0;
    this.paceLoggedMs = 0;
    /** counts starts, so a reading loop from an earlier start knows to end */
    this.sweepRun = 0;
    /** the refusals last written to the log, so the same line is not repeated every apply */
    this.refusedLogged = '';
    this.handBackLogged = '';
    /** the analyzer's own settings, read before SoundBase changed any */
    this.snapshot = null;
    /** true once the analyzer has its own settings back and is the user's again */
    this.restored = false;
    this.idleTimer = null;
    this.lastRequest = null;
    this.sweeping = false;
    this.lock = Promise.resolve();
    /** assigned by the shell */
    this.onFatal = null;
    this.onWarnings = null;
    this.onEffectiveConfig = null;
  }

  /** Run `fn` with exclusive use of the instrument. */
  exclusive(fn) {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  async open() {
    const instrument = new SHA850A({
      host: this.host,
      port: this.port,
      connection: this.connection,
    });
    instrument.onFatal = (err) =>
      this.onFatal?.(
        new Error(
          `Lost the connection to the analyzer at ${this.host}: ${err?.message ?? 'connection closed'}`
        )
      );
    try {
      await instrument.connect();
    } catch (err) {
      throw new Error(
        `Could not reach a Siglent analyzer at ${this.host}: ${err.message}. ` +
          'Check the address, that the analyzer is on the same network, and its LAN settings under System > Interface > LAN.'
      );
    }
    const identity = instrument.identity;
    if (!isSupportedModel(identity.model)) {
      await instrument.close();
      throw new Error(
        `${this.host} is a ${identity.manufacturer} ${identity.model}, not one of the Siglent analyzers this plugin supports.`
      );
    }
    if (deviceProductMismatch(this.deviceProduct, identity.model)) {
      await instrument.close();
      throw new Error(
        `The analyzer at ${this.host} is a ${identity.model}, but the selected product is ${this.deviceProduct}. Select the matching model in SoundBase.`
      );
    }
    this.instrument = instrument;
    markBusy(this.host, +1); // discovery leaves an open analyzer alone
    // a freshly opened analyzer has had nothing applied: forget what the last
    // one was set to, so every setting is sent again and none is assumed
    this.sameResult = new Set();
    this.resultKey = null;
    this.effective = null;
    this.refusedLogged = '';
    this.handBackLogged = '';
    try {
      this.snapshot = null;
      this.restored = false;
      this.lastRequest = null;
      await instrument.prepare({
        beforeChanges: async () => {
          this.snapshot = await instrument.readSettings().catch((err) => {
            console.log(
              `[net:${this.host}] could not read the analyzer's own settings, so they will not be put back: ${err.message}`
            );
            return null;
          });
        },
      });
    } catch (err) {
      this.instrument = null;
      markBusy(this.host, -1);
      await instrument.close();
      throw new Error(
        `The ${identity.model} at ${this.host} answered but could not be set up for sweeping: ${err.message}`
      );
    }
    console.log(
      `[net:${this.host}] ${identity.model} firmware ${identity.firmware ?? '?'} over ${instrument.transport}`
    );
    const profile = instrument.profile;

    return {
      capabilities: {
        minFrequencyHz: MIN_FREQUENCY_HZ,
        maxFrequencyHz: maxFrequencyFor(identity.model),
        rbwHz: [...profile.rbwHz],
        vbwHz: [...profile.vbwHz],
        minRefLevelDbm: profile.minRefLevelDbm,
        maxRefLevelDbm: profile.maxRefLevelDbm,
        // 751 points and no way to change it: SoundBase then offers no
        // point-count control for this analyzer (contract: autoPointCount)
        ...(profile.fixedPointCount ? { autoPointCount: true } : {}),
        controls: [
          {
            id: 'detector',
            type: 'dropdown',
            label: 'Detector',
            default: 'POS',
            choices: DETECTOR_CHOICES,
            help: 'Positive peak is the safe choice for finding occupied channels: it never under-reads a carrier.',
          },
          {
            id: 'attenuation',
            type: 'dropdown',
            label: 'Attenuation',
            default: 'auto',
            choices: attenuationChoices(profile),
            help: 'Auto couples the attenuator to the reference level. Raise it if strong nearby transmitters are compressing the front end.',
          },
          {
            id: 'preamp',
            type: 'dropdown',
            label: 'Preamplifier',
            default: 'on',
            choices: [
              { id: 'on', label: 'On' },
              { id: 'off', label: 'Off' },
            ],
            help: 'Internal preamp. On lowers the noise floor so weak carriers show. Switch it off next to strong transmitters.',
          },
          {
            id: 'sweepRule',
            type: 'dropdown',
            label: 'Sweep rule',
            default: 'normal',
            choices: [
              { id: 'normal', label: 'Normal' },
              { id: 'accuracy', label: 'Accuracy' },
            ],
            help: 'How the analyzer picks its automatic sweep time. Accuracy sweeps about four times slower.',
          },
          {
            id: 'vbwHz',
            type: 'dropdown',
            label: 'VBW',
            default: 'auto',
            choices: vbwChoices(profile),
            help: 'Video bandwidth. Auto couples VBW to RBW.',
          },
          {
            id: 'refLevelDbm',
            type: 'number',
            label: 'Ref level',
            unit: 'dBm',
            default: DEFAULT_REF_LEVEL_DBM,
            min: profile.minRefLevelDbm,
            max: profile.maxRefLevelDbm,
            step: 1,
            help: 'Reference level at the top of the analyzer display.',
          },
        ],
      },
      identity: {
        manufacturer: identity.manufacturer,
        model: identity.model,
        firmware: identity.firmware,
        serial: identity.serial,
      },
    };
  }

  applyConfig(cfg = {}) {
    return this.exclusive(async () => {
      // SoundBase re-sends its configuration many times over, and (seen on a
      // real SVA1015X at spans over 150 MHz) keeps alternating between two
      // differently worded requests that leave the analyzer exactly as it
      // was. Each real apply is a few dozen commands, so:
      //  - a request already known to produce the present settings is
      //    answered from them, with nothing sent, for a while;
      //  - a request that turns out to change nothing does not restart the
      //    sweep (see #applyConfig), and is remembered as such.
      // After REPEAT_WINDOW_MS the request is really applied again, so
      // re-sending settings still puts right an analyzer someone has changed
      // from its front panel.
      const request = stableKey(cfg);
      this.lastRequest = cfg;
      if (this.restored) await this.#reclaim();
      if (
        this.effective &&
        this.sameResult.has(request) &&
        Date.now() - this.appliedAt < REPEAT_WINDOW_MS
      ) {
        this.repeatsSkipped += 1;
        return publicConfig(this.effective);
      }
      if (this.repeatsSkipped) {
        console.log(
          `[net:${this.host}] ${this.repeatsSkipped} repeated request(s) for the same settings were answered without sending anything`
        );
        this.repeatsSkipped = 0;
      }
      this.#reportTraces(); // what was read under the settings about to change
      if (request !== this.requestLogged) {
        this.requestLogged = request;
        console.log(`[net:${this.host}] requested ${request}`);
      }
      let applied;
      try {
        applied = await this.#applyConfig(cfg);
      } finally {
        // with no scan running the analyzer is given back after a wait, even
        // when the apply failed part-way
        if (!this.sweeping) this.#armIdleTimer();
      }
      // settings sent while no scan is running lock the front panel again
      if (!this.sweeping) await this.#handBack(this.instrument, 'settings applied with no scan running');
      const result = stableKey(applied);
      if (result !== this.resultKey) {
        this.resultKey = result;
        this.sameResult = new Set();
      }
      this.sameResult.add(request);
      this.appliedAt = Date.now();
      return applied;
    });
  }

  async #applyConfig(cfg) {
    const instrument = this.#requireInstrument();
    const previous = this.effective ?? { controls: {} };
    const effective = { controls: { ...previous.controls }, resolved: {} };

    // After each setting, ask the analyzer whether it took it (the LabVIEW
    // driver's Error Query, *ESR?), so the log can name the one it refused
    // rather than only say that something was. The first check catches
    // anything flagged since the last apply, which while scanning can only be
    // the sweep restart or a trace read.
    const refused = [];
    const check = async (what) => {
      const events = await instrument.readEventStatus();
      if (events !== null && events & 0x30) {
        refused.push(`${what} (${events & 0x20 ? 'not understood' : 'not applied'}, event status ${events})`);
      }
    };
    await check(this.sweeping ? 'restarting the sweep or reading the trace' : 'a command sent before these settings');

    // -- frequency range
    if (isNum(cfg.startHz) || isNum(cfg.stopHz) || !isNum(previous.startHz)) {
      const current =
        isNum(previous.startHz) && isNum(previous.stopHz)
          ? previous
          : await instrument.getFrequencyRange();
      const range = await instrument.setFrequencyRange(
        isNum(cfg.startHz) ? cfg.startHz : current.startHz,
        isNum(cfg.stopHz) ? cfg.stopHz : current.stopHz,
        { check }
      );
      effective.startHz = range.startHz;
      effective.stopHz = range.stopHz;
      await check('frequency range');
    } else {
      effective.startHz = previous.startHz;
      effective.stopHz = previous.stopHz;
    }

    // -- point count: stated directly, or as a spacing (pointCount wins)
    const wantedPoints = isNum(cfg.pointCount)
      ? cfg.pointCount
      : isNum(cfg.stepHz) && cfg.stepHz > 0
        ? (effective.stopHz - effective.startHz) / cfg.stepHz + 1
        : (previous.pointCount ?? DEFAULT_POINT_COUNT);
    effective.pointCount = await instrument.setPointCount(wantedPoints);
    await check('sweep points');
    if (!(effective.pointCount >= 2)) {
      throw new Error(`The analyzer reported an invalid sweep point count: ${effective.pointCount}`);
    }

    // -- RBW / VBW. The shell hands us its whole desired configuration, not
    // a delta, so a missing value is "the analyzer's choice", reported under
    // `resolved`; a manual value is echoed as the instrument snapped it.
    const rbw = await instrument.setRbw(isNum(cfg.rbwHz) ? cfg.rbwHz : null);
    await check('RBW');
    if (rbw.auto) effective.resolved.rbwHz = rbw.rbwHz;
    else effective.rbwHz = rbw.rbwHz;

    const controls = cfg.controls ?? {};
    const vbwInput = controls.vbwHz;
    let wantedVbw = isNum(cfg.vbwHz) ? cfg.vbwHz : null;
    if (vbwInput !== undefined) {
      wantedVbw = vbwInput === 'auto' || vbwInput === null ? null : Number(vbwInput);
      if (wantedVbw !== null && !Number.isFinite(wantedVbw)) wantedVbw = null;
    }
    const vbw = await instrument.setVbw(wantedVbw);
    await check('VBW');
    effective.resolved.vbwHz = vbw.vbwHz;
    if (!vbw.auto) effective.vbwHz = vbw.vbwHz;
    effective.controls.vbwHz = vbw.auto ? 'auto' : String(vbw.vbwHz);

    // -- reference level. Until SoundBase asks for one, use -20 dBm: with the
    // attenuator coupled to it, a high reference level raises the noise floor
    // and hides weak carriers.
    const wantedRef = isNum(controls.refLevelDbm) ? controls.refLevelDbm :
      isNum(cfg.refLevelDbm) ? cfg.refLevelDbm : null;
    const refLevel = wantedRef !== null
      ? await instrument.setRefLevel(wantedRef)
      : previous.refLevelDbm === undefined
        ? await instrument.setRefLevel(DEFAULT_REF_LEVEL_DBM)
        : await instrument.getRefLevel();
    await check('reference level');
    effective.refLevelDbm = refLevel;
    effective.resolved.refLevelDbm = refLevel;
    effective.controls.refLevelDbm = refLevel;

    // -- controls
    if (controls.detector !== undefined || previous.controls.detector === undefined) {
      const want = String(controls.detector ?? 'POS').toUpperCase();
      effective.controls.detector = await instrument.setDetector(
        DETECTORS.includes(want) ? want : 'POS'
      );
    }

    await check('detector');

    // preamp before attenuation: auto attenuation may re-couple when the
    // preamp changes, so the attenuator is read back last. No explicit choice
    // means on; 'off', false or 'false' mean off. Read back rather than trust
    // what we last set.
    const preampChoice = controls.preamp ?? previous.controls.preamp;
    const preampWanted = !['off', false, 'false'].includes(preampChoice);
    let preampOn = await instrument.getPreamp();
    if (preampWanted !== preampOn) preampOn = await instrument.setPreamp(preampWanted);
    effective.controls.preamp = preampOn ? 'on' : 'off';
    await check('preamp');
    this.preampRefused = preampWanted && !preampOn;

    if (controls.attenuation !== undefined || previous.controls.attenuation === undefined) {
      const want = controls.attenuation ?? 'auto';
      const atten = await instrument.setAttenuation(
        want === 'auto' || want === null ? 'auto' : Number(want)
      );
      effective.controls.attenuation = atten.auto ? 'auto' : String(atten.db);
    }
    effective.resolved.attenuationDb = (await instrument.getAttenuation()).db;
    await check('attenuation');

    if (controls.sweepRule !== undefined || previous.controls.sweepRule === undefined) {
      const want = SWEEP_RULES.includes(controls.sweepRule) ? controls.sweepRule : 'normal';
      effective.controls.sweepRule = await instrument.setSweepRule(want);
    }

    await check('sweep rule');

    // -- what this costs per sweep, so the host's stall watchdog can wait
    this.sweepTimeMs = await instrument.getSweepTimeMs();
    // traces arrive at the reading pace, which is what the watchdog is timing
    effective.resolved.sweepTimeMs = this.#basePaceMs() + SWEEP_OVERHEAD_MS;

    await check('sweep time');
    // say which settings the analyzer refused, once, and again only if that changes
    const refusedNow = refused.join('; ');
    if (refusedNow !== this.refusedLogged) {
      this.refusedLogged = refusedNow;
      console.log(
        refusedNow
          ? `[net:${this.host}] the analyzer refused: ${refusedNow}. The values below are what it reports.`
          : `[net:${this.host}] the analyzer now accepts every setting`
      );
    }

    // The analyzer keeps sweeping throughout. Start a fresh sweep and hold the
    // next trace until it has had time to finish, so no trace mixes old and
    // new settings.
    // ...but only if something changed. Re-applying what the analyzer already
    // has leaves its sweep, and the traces being read from it, alone.
    const changed =
      !this.effective || stableKey(publicConfig(effective)) !== stableKey(publicConfig(this.effective));
    if (changed) {
      if (this.sweeping) await instrument.restartSweep();
      this.#resetPace();
      this.previousTrace = null; // the next trace is not comparable with the last
      this.traceNotBefore = Date.now() + this.readIntervalMs;
    }

    this.effective = effective;
    this.#reportWarnings();
    console.log(
      `[net:${this.host}] applied ${(effective.startHz / 1e6).toFixed(3)}-${(effective.stopHz / 1e6).toFixed(3)} MHz ` +
        `points=${effective.pointCount} ` +
        `rbw=${effective.rbwHz ?? `auto(${effective.resolved.rbwHz})`} ` +
        `vbw=${effective.vbwHz ?? `auto(${effective.resolved.vbwHz})`} ` +
        `ref=${effective.refLevelDbm} dBm det=${effective.controls.detector} ` +
        `atten=${effective.controls.attenuation}(${effective.resolved.attenuationDb} dB) ` +
        `preamp=${effective.controls.preamp} rule=${effective.controls.sweepRule} ` +
        `sweepTime=${this.sweepTimeMs} ms` +
        (changed ? '' : ' (nothing changed; sweep left running)')
    );
    return publicConfig(effective);
  }

  #reportWarnings() {
    const warnings = [];
    if (this.preampRefused) {
      warnings.push({
        id: 'preamp-refused',
        severity: 'warning',
        message:
          `The analyzer did not switch its preamp on at a reference level of ${this.effective?.refLevelDbm ?? '?'} dBm. ` +
          'Try a lower reference level to get the preamp and its extra sensitivity back.',
      });
    }
    if (this.sweepTimeMs > SLOW_SWEEP_WARNING_MS) {
      warnings.push({
        id: 'slow-sweep',
        severity: 'warning',
        message:
          `One sweep takes ${(this.sweepTimeMs / 1000).toFixed(0)} s at this span and RBW. ` +
          'Widen the RBW or narrow the span for a live view.',
      });
    }
    this.onWarnings?.(warnings);
  }

  /**
   * Set the analyzer sweeping continuously, then read the trace as it stands
   * about once per sweep time. It sweeps on its own until stopSweep().
   */
  async startSweep(onTrace) {
    if (this.sweeping) return;
    this.#clearIdleTimer();
    await this.exclusive(async () => {
      const instrument = this.#requireInstrument();
      // given back since the last scan: take it again with the last settings
      // SoundBase asked for, which it will not send a second time
      if (this.restored) {
        await this.#reclaim();
        if (this.lastRequest) await this.#applyConfig(this.lastRequest);
      }
      await instrument.setContinuous(true);
      await instrument.restartSweep();
      this.#resetPace();
      this.previousTrace = null;
      this.traceNotBefore = Date.now() + this.readIntervalMs;
    });
    this.sweeping = true;
    // Each start gets its own run number, and a loop only carries on while it
    // is still the current run. Without it, a stop followed by a start inside
    // the loop's 100 ms nap left the old loop running beside the new one:
    // every quick restart added another reader, doubling then tripling the
    // requests to the analyzer and making the trace arrive in uneven bursts.
    const run = (this.sweepRun += 1);
    const current = () => this.sweeping && this.sweepRun === run;
    (async () => {
      let lastReadAt = 0;
      while (current()) {
        const interval = this.readIntervalMs;
        const wait = Math.max(this.traceNotBefore, lastReadAt + interval) - Date.now();
        if (wait > 0) {
          // short naps, so a stop or a settings change is noticed promptly
          await sleep(Math.min(wait, 100));
          continue;
        }
        try {
          const asked = Date.now();
          let readStarted = asked;
          const amplitudes = await this.exclusive(() => {
            if (!current() || Date.now() < this.traceNotBefore) return null;
            readStarted = Date.now();
            return this.#requireInstrument().readTrace();
          });
          lastReadAt = Date.now();
          if (current() && amplitudes) {
            this.#updateTraceGeometry(amplitudes.length);
            this.#adjustPace(this.#noteTrace(amplitudes, lastReadAt - readStarted, readStarted - asked));
            onTrace(amplitudes);
          }
        } catch (err) {
          if (!current()) return;
          this.sweeping = false;
          this.onFatal?.(
            new Error(
              `The analyzer at ${this.host} stopped answering while scanning: ${err.message}`
            )
          );
          return;
        }
      }
    })();
  }

  /** The gap to start from: the reported sweep time with room to spare. */
  #basePaceMs() {
    return Math.max(MIN_TRACE_INTERVAL_MS, Math.round(this.sweepTimeMs * SWEEP_TIME_MARGIN));
  }

  #maxPaceMs() {
    return Math.max(MAX_TRACE_INTERVAL_MS, this.sweepTimeMs * 6);
  }

  /** New settings, or a new scan: what was learned about the old pace no longer applies. */
  #resetPace() {
    this.readIntervalMs = this.#basePaceMs();
    this.readFloorMs = this.readIntervalMs;
    this.freshRun = 0;
    this.paceLoggedMs = this.readIntervalMs;
  }

  /**
   * `fresh` is whether the trace just read differs from the one before. An
   * identical trace means the analyzer had not finished a sweep since the last
   * read (which restarted it), so leave it longer next time, and do not drift
   * back to a gap known to be too short.
   */
  #adjustPace(fresh) {
    if (fresh === null) return;
    if (!fresh) {
      const max = this.#maxPaceMs();
      this.readFloorMs = Math.min(max, Math.round(this.readIntervalMs * PACE_FLOOR_MARGIN));
      this.readIntervalMs = Math.min(max, Math.round(this.readIntervalMs * PACE_BACKOFF));
      this.freshRun = 0;
    } else if ((this.freshRun += 1) >= PACE_STEADY_READS) {
      this.freshRun = 0;
      this.readIntervalMs = Math.max(this.readFloorMs, Math.round(this.readIntervalMs * PACE_NARROW));
    }
    // say so when the pace has moved a long way, not at every small step
    const ratio = this.readIntervalMs / (this.paceLoggedMs || 1);
    if (ratio >= 2 || ratio <= 0.5) {
      this.paceLoggedMs = this.readIntervalMs;
      console.log(
        `[net:${this.host}] the analyzer ${ratio >= 2 ? 'had not finished a sweep between reads' : 'is keeping up'}; reading its trace every ${this.readIntervalMs} ms now (it reports a ${this.sweepTimeMs} ms sweep)`
      );
    }
  }

  /**
   * Keep score of the traces being read, and say so in the log every
   * TRACE_REPORT_MS. This is how a stutter gets located: slow or uneven reads
   * point at the link or the analyzer's remote control; many traces that are
   * identical to the one before, or only partly new, mean the analyzer is
   * updating its trace more slowly than the sweep time it reports; a steady,
   * fully fresh stream means the hold-up is after the plugin.
   */
  #noteTrace(amplitudes, readMs, waitedMs) {
    const now = Date.now();
    const t = (this.traceStats ??= newTraceStats(now));
    if (t.lastAt) t.maxGapMs = Math.max(t.maxGapMs, now - t.lastAt);
    t.lastAt = now;
    t.count += 1;
    t.readMs += readMs;
    t.maxReadMs = Math.max(t.maxReadMs, readMs);
    t.maxWaitedMs = Math.max(t.maxWaitedMs, waitedMs);
    const previous = this.previousTrace;
    let isFresh = null; // unknown for the first trace, or after the point count changed
    if (previous && previous.length === amplitudes.length) {
      let fresh = 0;
      for (let i = 0; i < amplitudes.length; i++) if (amplitudes[i] !== previous[i]) fresh += 1;
      if (fresh === 0) t.identical += 1;
      else t.freshShare += fresh / amplitudes.length;
      if (fresh > 0) t.updated += 1;
      isFresh = fresh > 0;
    }
    this.previousTrace = amplitudes;
    if (now - t.since >= TRACE_REPORT_MS) this.#reportTraces();
    return isFresh;
  }

  #reportTraces() {
    const t = this.traceStats;
    this.traceStats = null;
    if (!t) return;
    const seconds = (Date.now() - t.since) / 1000;
    // a handful of traces over a fraction of a second gives a misleading rate
    if (t.count < 3 || seconds < 1) return;
    const e = this.effective;
    console.log(
      `[net:${this.host}] traces over ${seconds.toFixed(1)} s` +
        (e ? ` at ${(e.startHz / 1e6).toFixed(3)}-${(e.stopHz / 1e6).toFixed(3)} MHz` : '') +
        `: ${t.count} read (${(t.count / seconds).toFixed(1)}/s), ` +
        `read time avg ${Math.round(t.readMs / t.count)} ms max ${t.maxReadMs} ms, ` +
        `longest gap ${t.maxGapMs} ms, longest wait for the analyzer ${t.maxWaitedMs} ms, ` +
        `reading every ${this.readIntervalMs} ms, ` +
        `${t.identical} identical to the one before, ` +
        `updated ones ${t.updated ? Math.round((100 * t.freshShare) / t.updated) : 0}% new on average`
    );
  }

  /** FFT sweeps may return a different number of points than the setting. */
  #updateTraceGeometry(count) {
    if (!this.effective || count === this.effective.pointCount) return;
    if (typeof this.onEffectiveConfig !== 'function') {
      throw new Error(`The analyzer returned ${count} trace points, but the host cannot accept updated sweep geometry`);
    }
    console.log(`[net:${this.host}] the analyzer returned ${count} trace points; updating sweep geometry`);
    this.effective.pointCount = count;
    this.onEffectiveConfig(publicConfig(this.effective));
  }

  /** SoundBase said stop: the analyzer stops sweeping too. */
  async stopSweep() {
    const wasSweeping = this.sweeping;
    this.sweeping = false;
    this.#reportTraces();
    this.previousTrace = null;
    const instrument = this.instrument;
    if (!wasSweeping || !instrument?.connected) return;
    await this.exclusive(async () => {
      await instrument.setContinuous(false).catch((err) => {
        console.log(`[net:${this.host}] could not stop the analyzer sweeping: ${err.message}`);
      });
      await this.#handBack(instrument, 'scan stopped');
    });
    this.#armIdleTimer();
  }

  /**
   * Give the analyzer's front panel back. Without this it shows its
   * remote-control lock until someone presses Esc on it. Never throws.
   */
  async #handBack(instrument, when) {
    if (!instrument?.connected) return;
    let outcome;
    try {
      outcome = (await instrument.releaseToLocal())
        ? 'front panel handed back'
        : 'no way to hand the front panel back over this connection';
    } catch (err) {
      outcome = `the analyzer would not hand its front panel back (${err.message})`;
    }
    const line = `${when}: ${outcome}`;
    if (this.handBackLogged !== line) console.log(`[net:${this.host}] ${line}`);
    this.handBackLogged = line;
  }

  #clearIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** With no scan running, the analyzer gets its own settings back after a wait. */
  #armIdleTimer() {
    this.#clearIdleTimer();
    if (!this.instrument) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      const instrument = this.instrument;
      this.exclusive(async () => {
        if (this.sweeping || this.restored || this.instrument !== instrument) return;
        await this.#giveBack(instrument, 'no scan for a while');
      }).catch(() => {});
    }, idleRestoreMs);
    this.idleTimer.unref?.();
  }

  /**
   * Put the analyzer back as it was found and free its front panel. Run inside
   * exclusive(). Never throws: whatever goes wrong, the analyzer is at least
   * left sweeping.
   *
   * Settings found with the sweep stopped were left by a session that never
   * gave the analyzer back (a crash, a pulled cable): they are SoundBase's own,
   * so only the sweep is turned back on.
   */
  async #giveBack(instrument, when) {
    if (!instrument?.connected) return;
    this.restored = true;
    const snapshot = this.snapshot;
    try {
      if (!snapshot || snapshot.continuous === false) {
        await instrument.setContinuous(true);
        console.log(`[net:${this.host}] ${when}: the analyzer is sweeping again on the settings it has`);
      } else {
        const differences = await instrument.restoreSettings(snapshot);
        console.log(
          differences.length
            ? `[net:${this.host}] ${when}: the analyzer's own settings were put back, except: ${differences.join('; ')}`
            : `[net:${this.host}] ${when}: the analyzer's own settings were put back`
        );
      }
    } catch (err) {
      console.log(`[net:${this.host}] ${when}: could not put the analyzer's own settings back: ${err.message}`);
      if (instrument.connected) await instrument.setContinuous(true).catch(() => {});
    }
    await this.#handBack(instrument, when);
  }

  /**
   * Take the analyzer again after it was given back: whatever is on it now,
   * front-panel changes included, is what gets put back next time. Run inside
   * exclusive().
   */
  async #reclaim() {
    const instrument = this.#requireInstrument();
    this.snapshot = await instrument.readSettings().catch(() => this.snapshot);
    this.restored = false;
    await instrument.takeOver();
    // the analyzer holds its own settings now, not the ones last applied
    this.effective = null;
    this.sameResult = new Set();
    this.resultKey = null;
  }

  /** Release the instrument, sweeping again for whoever picks it up next. */
  async close() {
    this.sweeping = false;
    this.#clearIdleTimer();
    const instrument = this.instrument;
    this.instrument = null;
    if (!instrument) return;
    markBusy(this.host, -1);
    await this.exclusive(async () => {
      if (this.restored) await this.#handBack(instrument, 'disconnected');
      else await this.#giveBack(instrument, 'disconnected');
      await instrument.close();
    });
  }

  #requireInstrument() {
    if (!this.instrument) {
      throw new Error(`the analyzer at ${this.host} is not open`);
    }
    return this.instrument;
  }
}

function deviceProductMismatch(product, model) {
  return Boolean(product && product !== productFor(model));
}

/** A request as text, the same whatever order its fields came in. */
function stableKey(value) {
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableKey(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function publicConfig(effective) {
  return {
    ...effective,
    controls: { ...effective.controls },
    resolved: { ...effective.resolved },
  };
}

/** "192.168.1.50, 10.0.0.7:5026" -> [{ host, port }] (port null = the standard ones) */
function parseAddresses(raw) {
  if (typeof raw !== 'string') return [];
  return raw
    .split(/[,\s]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const match = /^(.+?)(?::(\d+))?$/.exec(entry);
      return { host: match[1], port: match[2] ? Number(match[2]) : null };
    });
}

function deviceId(host, port) {
  return port ? `net:${host}:${port}` : `net:${host}`;
}

function addressOf(device) {
  const config = device?.config ?? {};
  const connection = CONNECTIONS.includes(config.connection) ? config.connection : 'auto';
  if (typeof config.host === 'string' && config.host.trim()) {
    const port = Number(config.port);
    return {
      host: config.host.trim(),
      port: Number.isInteger(port) && port > 0 ? port : null,
      connection,
    };
  }
  // a device the plugin found carries no typed address: it is in the id
  const match = /^net:(.+?)(?::(\d+))?$/.exec(device?.id ?? '');
  if (match) {
    const port = Number(match[2] ?? config.port);
    return { host: match[1], port: Number.isInteger(port) && port > 0 ? port : null, connection };
  }
  throw new Error(
    `device ${device?.id} has no address: add the analyzer under Analyzer addresses in the plugin's settings`
  );
}
