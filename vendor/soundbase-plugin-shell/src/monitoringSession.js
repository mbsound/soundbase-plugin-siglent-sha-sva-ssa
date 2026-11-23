import {
  METER_TICK_MS,
  SSE_EVENTS,
  createStatePatch,
} from '@soundbase/plugin-contract';

const stableStringify = (value) => {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
};

const isPlainObject = (v) =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * One device's ChannelMonitoring state path: the adapter calls
 * `onState(key, value, operation?)`, the session turns each call into a wire
 * patch through `createStatePatch`, and emits `device-state` on the event hub.
 *
 * Two things happen between the adapter and the wire, both promised by the
 * module spec (channel-monitoring.openapi.yaml, "Meter rate budget"):
 *
 * - `meters` is coalesced to at most one patch per tick, keeping the latest
 *   reading per channel, so a plugin that reports at 1 kHz costs the host 20
 *   events a second, not a thousand.
 * - every other key drops an emission whose value is identical to the one
 *   before it, so an adapter that re-reports from a timer is free.
 *
 * A call the contract cannot turn into a patch — an unknown key, an
 * undeclared extension key, a disallowed operation — is dropped and reported
 * through `onDrop`, which the shell routes to a plugin-level warning. Never
 * silently: a plugin author must be able to see that their state is not
 * arriving.
 */
export class MonitoringSession {
  constructor({ deviceId, manifest, events, log, onDrop, tickMs }) {
    this.deviceId = deviceId;
    this.manifest = manifest;
    this.events = events;
    this.log = log;
    this.onDrop = onDrop;
    this.tickMs = tickMs ?? METER_TICK_MS;
    this.adapter = null;
    this.lastByKey = new Map();
    this.pendingMeters = null;
    this.meterTimer = null;
    this.lastMeterEmitAt = 0;
    this.dropped = 0;
    this.closed = false;
  }

  /** Wires an opened adapter's `onState` to this session. */
  attach(adapter) {
    this.adapter = adapter;
    adapter.onState = (key, value, operation) =>
      this.onState(adapter, key, value, operation);
  }

  onState(adapter, key, value, operation) {
    // a report from an adapter that is no longer this device's — one that
    // died and was replaced — must not land as the new adapter's state
    if (adapter !== this.adapter || this.closed) return;
    let patch;
    try {
      patch = createStatePatch(this.manifest, key, value, operation);
    } catch (err) {
      this.drop(key, err?.message || String(err));
      return;
    }
    if (patch.key === 'meters') {
      this.queueMeters(patch);
      return;
    }
    // a value the wire cannot carry (BigInt, a cycle) is a plugin bug the
    // author has to see, not an exception thrown back through onState
    let serialized;
    try {
      serialized = stableStringify(patch.value);
    } catch (err) {
      this.drop(key, `value is not serializable: ${err?.message || err}`);
      return;
    }
    if (this.lastByKey.get(patch.key) === serialized) return;
    this.lastByKey.set(patch.key, serialized);
    this.emit([patch]);
  }

  queueMeters(patch) {
    if (!isPlainObject(patch.value)) {
      this.drop('meters', 'meters value must be { timestamp, channels }');
      return;
    }
    const incoming = isPlainObject(patch.value.channels)
      ? patch.value.channels
      : {};
    const pending = this.pendingMeters;
    this.pendingMeters = {
      operation: patch.operation,
      value: {
        timestamp: patch.value.timestamp ?? Date.now(),
        channels: { ...pending?.value.channels, ...incoming },
      },
    };
    if (this.meterTimer) return;
    const wait = Math.max(0, this.tickMs - (Date.now() - this.lastMeterEmitAt));
    this.meterTimer = setTimeout(() => this.flushMeters(), wait);
    this.meterTimer.unref?.();
  }

  flushMeters() {
    this.meterTimer = null;
    const pending = this.pendingMeters;
    this.pendingMeters = null;
    if (!pending || this.closed) return;
    this.lastMeterEmitAt = Date.now();
    this.emit([
      {
        key: 'meters',
        scope: 'device',
        operation: pending.operation,
        value: pending.value,
      },
    ]);
  }

  emit(patches) {
    this.events.emit(SSE_EVENTS.DEVICE_STATE, {
      deviceId: this.deviceId,
      patches,
    });
  }

  drop(key, reason) {
    this.dropped += 1;
    this.log('warn', `dropped state patch ${String(key)}: ${reason}`);
    this.onDrop?.({
      deviceId: this.deviceId,
      key,
      reason,
      count: this.dropped,
    });
  }

  /** Forgets the adapter and the identical-value memory; a re-open starts clean. */
  detach() {
    if (this.meterTimer) {
      clearTimeout(this.meterTimer);
      this.meterTimer = null;
    }
    this.pendingMeters = null;
    this.lastByKey.clear();
    this.adapter = null;
  }

  shutdown() {
    this.closed = true;
    this.detach();
  }
}
