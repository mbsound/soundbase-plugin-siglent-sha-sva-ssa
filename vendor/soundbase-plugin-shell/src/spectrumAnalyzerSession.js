import { HttpError } from './httpUtil.js';
import { createSweepEnvelope, createTraceAccumulator } from './traceMode.js';

export const DEFAULT_TRACE_MODE = 'clear-write';
export const TRACE_HOLD_MS = 5_000;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

function mergeConfig(current, patch) {
  const next = { ...current };
  // start/stop win over center/span
  if (isNum(patch.startHz) && isNum(patch.stopHz)) {
    next.startHz = patch.startHz;
    next.stopHz = patch.stopHz;
  } else if (isNum(patch.centerHz) && isNum(patch.spanHz)) {
    next.startHz = patch.centerHz - patch.spanHz / 2;
    next.stopHz = patch.centerHz + patch.spanHz / 2;
  } else {
    if (isNum(patch.startHz)) next.startHz = patch.startHz;
    if (isNum(patch.stopHz)) next.stopHz = patch.stopHz;
  }
  // pointCount wins over stepHz; whichever arrives last replaces the other
  if (isNum(patch.pointCount)) {
    next.pointCount = Math.round(patch.pointCount);
    next.stepHz = undefined;
  } else if (isNum(patch.stepHz)) {
    next.stepHz = patch.stepHz;
    next.pointCount = undefined;
  }
  if ('rbwHz' in patch)
    next.rbwHz = isNum(patch.rbwHz) ? patch.rbwHz : undefined;
  if ('vbwHz' in patch)
    next.vbwHz = isNum(patch.vbwHz) ? patch.vbwHz : undefined;
  if (isNum(patch.refLevelDbm)) next.refLevelDbm = patch.refLevelDbm;
  if (typeof patch.traceMode === 'string') next.traceMode = patch.traceMode;
  // Device-declared controls (capabilities.controls). The shell never
  // interprets them — it merges by id so a patch can carry one knob, and hands
  // the whole set to the adapter, which is the only thing that knows what they
  // mean. An explicit null is a value ("auto"), not an erasure.
  if (patch.controls && typeof patch.controls === 'object') {
    next.controls = { ...(next.controls || {}), ...patch.controls };
  }
  // Some hosts expose native settings through device-declared controls. Keep
  // identically named controls and native settings in sync across patches.
  if (next.controls) {
    next.controls = { ...next.controls };
    if (patch.controls && 'vbwHz' in patch.controls) {
      const value = patch.controls.vbwHz;
      const hz = value === 'auto' || value == null || value === '' ? NaN : Number(value);
      next.vbwHz = Number.isFinite(hz) ? hz : undefined;
    } else if ('vbwHz' in patch && 'vbwHz' in next.controls) {
      next.controls.vbwHz = isNum(patch.vbwHz) ? String(patch.vbwHz) : 'auto';
    }
    if (patch.controls && 'refLevelDbm' in patch.controls) {
      if (isNum(patch.controls.refLevelDbm)) next.refLevelDbm = patch.controls.refLevelDbm;
    } else if (isNum(patch.refLevelDbm) && 'refLevelDbm' in next.controls) {
      next.controls.refLevelDbm = patch.refLevelDbm;
    }
  }
  return next;
}

function toAdapterConfig(desired) {
  const span =
    isNum(desired.startHz) && isNum(desired.stopHz)
      ? desired.stopHz - desired.startHz
      : null;
  let pointCount = desired.pointCount;
  if (
    !isNum(pointCount) &&
    isNum(desired.stepHz) &&
    desired.stepHz > 0 &&
    span > 0
  ) {
    pointCount = Math.max(2, Math.round(span / desired.stepHz) + 1);
  }
  const cfg = {};
  if (isNum(desired.startHz)) cfg.startHz = desired.startHz;
  if (isNum(desired.stopHz)) cfg.stopHz = desired.stopHz;
  if (isNum(pointCount)) cfg.pointCount = pointCount;
  if (isNum(desired.stepHz)) cfg.stepHz = desired.stepHz;
  if (isNum(desired.rbwHz)) cfg.rbwHz = desired.rbwHz;
  if (isNum(desired.vbwHz)) cfg.vbwHz = desired.vbwHz;
  if (isNum(desired.refLevelDbm)) cfg.refLevelDbm = desired.refLevelDbm;
  if (desired.controls) cfg.controls = { ...desired.controls };
  return cfg;
}

function buildEffective(desired, applied) {
  const startHz = isNum(applied?.startHz) ? applied.startHz : desired.startHz;
  const stopHz = isNum(applied?.stopHz) ? applied.stopHz : desired.stopHz;
  const pointCount = isNum(applied?.pointCount)
    ? applied.pointCount
    : desired.pointCount;
  if (!isNum(startHz) || !isNum(stopHz) || !isNum(pointCount)) {
    throw new HttpError(
      502,
      'bad_adapter_config',
      'applyConfig must resolve startHz, stopHz and pointCount'
    );
  }
  const effective = {
    startHz,
    stopHz,
    centerHz: (startHz + stopHz) / 2,
    spanHz: stopHz - startHz,
    pointCount,
    stepHz: pointCount > 1 ? (stopHz - startHz) / (pointCount - 1) : 0,
    traceMode: desired.traceMode || DEFAULT_TRACE_MODE,
  };
  const rbwHz = isNum(applied?.rbwHz)
    ? applied.rbwHz
    : isNum(applied?.resolved?.rbwHz) ? undefined : desired.rbwHz;
  if (isNum(rbwHz)) effective.rbwHz = rbwHz;
  const vbwHz = isNum(applied?.vbwHz)
    ? applied.vbwHz
    : isNum(applied?.resolved?.vbwHz) ? undefined : desired.vbwHz;
  const refLevelDbm = isNum(applied?.refLevelDbm) ? applied.refLevelDbm : desired.refLevelDbm;
  if (isNum(vbwHz)) effective.vbwHz = vbwHz;
  if (isNum(refLevelDbm)) effective.refLevelDbm = refLevelDbm;
  // the adapter's echo wins: it reports what the device settled on (a clamped
  // reference level, the bandwidth an 'auto' request resolved to)
  const controls = applied?.controls ?? desired.controls;
  if (controls && typeof controls === 'object')
    effective.controls = { ...controls };
  if (applied?.resolved && typeof applied.resolved === 'object') {
    const resolved = {};
    for (const [key, value] of Object.entries(applied.resolved)) {
      if (isNum(value)) resolved[key] = value;
    }
    if (Object.keys(resolved).length) effective.resolved = resolved;
  }
  return effective;
}

// one device's sweep lifecycle: config serialization, sweep-id bookkeeping,
// trace-mode accumulation and the long-poll waiters
export class SpectrumAnalyzerSession {
  constructor({ ensureAdapter, log }) {
    this.ensureAdapter = ensureAdapter;
    this.log = log;
    this.desired = { traceMode: DEFAULT_TRACE_MODE };
    this.effective = null;
    this.snapshot = null;
    this.pending = null;
    this.applying = false;
    this.applyChain = null;
    this.accumulator = createTraceAccumulator();
    // the raw sweeps since the last trace served
    this.envelope = createSweepEnvelope();
    // each named series' own accumulator and envelope, so each curve is held
    // on its own: Map<name, { accumulator, envelope }>
    this.seriesHolds = new Map();
    this.warnedSeries = false;
    this.sweeping = false;
    this.sweepId = 0;
    this.servedSweepId = 0;
    // the sweep the envelope starts after: the last trace its owner took
    this.envelopeSinceId = 0;
    this.latest = null;
    this.waiters = new Set();
  }

  getConfig() {
    return this.effective;
  }

  async applyConfig(patch) {
    this.pending = mergeConfig(this.pending ?? this.desired, patch || {});
    if (!this.applying) this.applyChain = this.#drain();
    await this.applyChain;
    return this.effective;
  }

  async #drain() {
    this.applying = true;
    try {
      while (this.pending) {
        // newest pending config wins; intermediates are dropped, never queued
        const desired = this.pending;
        this.pending = null;
        this.desired = desired;
        const adapter = await this.ensureAdapter();
        const applied = await adapter.applyConfig(toAdapterConfig(desired));
        this.effective = buildEffective(desired, applied);
        this.snapshot = {
          startHz: this.effective.startHz,
          stopHz: this.effective.stopHz,
          pointCount: this.effective.pointCount,
        };
        this.#reconfigured();
      }
    } finally {
      this.applying = false;
    }
  }

  /**
   * The device is sweeping a configuration this client did not apply —
   * another client that controls it retuned it — and the adapter says so.
   * Traces are labelled with it from now on. What this client asked for is
   * kept, for when it takes control back. Ignored mid-apply: the apply in
   * flight is about to say what the device sweeps.
   */
  adoptEffective(applied) {
    if (this.applying) return;
    try {
      this.effective = buildEffective(this.desired, applied);
    } catch (err) {
      this.log('warn', `ignoring an effective config: ${err?.message || err}`);
      return;
    }
    this.snapshot = {
      startHz: this.effective.startHz,
      stopHz: this.effective.stopHz,
      pointCount: this.effective.pointCount,
    };
    this.#reconfigured();
  }

  #resetAccumulation() {
    this.accumulator.reset();
    this.seriesHolds.clear();
    this.envelope.reset();
  }

  #resetEnvelopes() {
    this.envelope.reset();
    for (const { envelope } of this.seriesHolds.values()) envelope.reset();
  }

  // a new configuration starts the holds over and lets a dropped series be
  // logged again; starting a sweep only does the first
  #reconfigured() {
    this.#resetAccumulation();
    this.warnedSeries = false;
  }

  async start() {
    const adapter = await this.ensureAdapter();
    if (!this.effective) await this.applyConfig({});
    // The host reads from sweep 0 again after every start while sweep ids
    // carry on, so the envelope is the next reader from 0's.
    this.envelopeSinceId = 0;
    if (this.sweeping) return this.status();
    this.#resetAccumulation();
    await adapter.startSweep((amps, series) => this.#onTrace(amps, series));
    this.sweeping = true;
    return this.status();
  }

  async stop() {
    if (this.sweeping) {
      this.sweeping = false;
      const adapter = await this.ensureAdapter();
      await adapter.stopSweep();
    }
    this.#releaseWaiters();
    return this.status();
  }

  status() {
    return { sweeping: this.sweeping, sweepId: this.sweepId };
  }

  /**
   * @returns {Promise<object|null>} the trace, or null when none has ever completed
   */
  async getTrace({ sinceSweepId, holdMs = TRACE_HOLD_MS } = {}) {
    const since = isNum(sinceSweepId) ? sinceSweepId : this.servedSweepId;
    // The envelope covers the sweeps since the trace its owner last took, so
    // it is only this reader's when this reader is the one that took it.
    const owner = since === this.envelopeSinceId;
    if (this.latest && this.latest.sweepId > since)
      return this.#serve(this.latest, owner);
    // holding is only useful while sweeps are actually being produced
    if (!this.sweeping)
      return this.latest ? this.#serve(this.latest, owner) : null;
    const fresh = await this.#waitForTrace(since, holdMs);
    if (fresh) return this.#serve(fresh, owner);
    return this.latest ? this.#serve(this.latest, owner) : null;
  }

  #serve(trace, owner) {
    this.servedSweepId = Math.max(this.servedSweepId, trace.sweepId);
    // Another reader's trace leaves the envelope alone: it is the owner's,
    // and covers sweeps the owner has not seen yet.
    if (!owner || trace.sweepId <= this.envelopeSinceId) return trace;
    this.envelopeSinceId = trace.sweepId;
    const envelope = this.envelope.take();
    const seriesEnvelopes = new Map();
    for (const [name, { envelope: each }] of this.seriesHolds) {
      const taken = each.take();
      if (taken) seriesEnvelopes.set(name, taken);
    }
    this.#resetEnvelopes();
    if (!envelope && seriesEnvelopes.size === 0) return trace;
    const served = { ...trace };
    if (envelope) served.envelope = envelope;
    if (trace.series && seriesEnvelopes.size > 0) {
      served.series = trace.series.map((entry) =>
        seriesEnvelopes.has(entry.name)
          ? { ...entry, envelope: seriesEnvelopes.get(entry.name) }
          : entry
      );
    }
    return served;
  }

  #waitForTrace(since, holdMs) {
    return new Promise((resolve) => {
      const waiter = { since, resolve: null, timer: null };
      const settle = (trace) => {
        if (!this.waiters.has(waiter)) return;
        this.waiters.delete(waiter);
        clearTimeout(waiter.timer);
        resolve(trace);
      };
      waiter.resolve = settle;
      waiter.timer = setTimeout(() => settle(null), holdMs);
      waiter.timer.unref?.();
      this.waiters.add(waiter);
    });
  }

  #releaseWaiters() {
    for (const waiter of [...this.waiters]) waiter.resolve(this.latest);
  }

  #onTrace(raw, rawSeries) {
    // a trace produced while a new config is being applied belongs to neither
    // configuration — drop it rather than mislabel it
    if (this.applying || !this.effective || !this.snapshot) return;
    if (!raw || raw.length === 0) return;
    const { traceMode } = this.effective;
    this.envelope.add(raw);
    const amps = this.accumulator.apply(traceMode, raw);
    const { startHz, stopHz } = this.snapshot;
    const pointCount = amps.length;
    const series = this.#accumulateSeries(traceMode, rawSeries, pointCount);
    this.sweepId += 1;
    this.latest = {
      startHz,
      stopHz,
      stepHz: pointCount > 1 ? (stopHz - startHz) / (pointCount - 1) : 0,
      pointCount,
      sweepId: this.sweepId,
      timestamp: new Date().toISOString(),
      unit: 'dBm',
      amplitudesDbm: amps.slice(),
    };
    if (series.length > 0) this.latest.series = series;
    for (const waiter of [...this.waiters]) {
      if (this.latest.sweepId > waiter.since) waiter.resolve(this.latest);
    }
  }

  /**
   * The named curves an adapter sent beside its primary trace, each held
   * under the trace mode exactly as the primary is. A curve has to share the
   * primary's axis, so one with the wrong length is dropped rather than drawn
   * at the wrong frequencies, as is one with no name or a name already used,
   * or with anything but numbers in it.
   */
  #accumulateSeries(traceMode, rawSeries, pointCount) {
    const live = new Map();
    const series = [];
    const listed = Array.isArray(rawSeries);
    // leaving the argument out is how a single-curve adapter sends none
    if (!listed && rawSeries != null) {
      this.#warnSeries(
        () =>
          'ignoring trace series: the second argument to onTrace has to be ' +
          'an array of { name, amplitudesDbm }'
      );
    }
    for (const entry of listed ? rawSeries : []) {
      const name = entry?.name;
      const amps = entry?.amplitudesDbm;
      const usable =
        typeof name === 'string' &&
        name !== '' &&
        !live.has(name) &&
        (Array.isArray(amps) || ArrayBuffer.isView(amps)) &&
        amps.length === pointCount &&
        Array.prototype.every.call(amps, isNum);
      if (!usable) {
        this.#warnSeries(
          () =>
            `dropping trace series ${JSON.stringify(name)}: a series needs a ` +
            `unique name and ${pointCount} numbers, one per point of the ` +
            `primary trace`
        );
        continue;
      }
      const hold = this.seriesHolds.get(name) ?? {
        accumulator: createTraceAccumulator(),
        envelope: createSweepEnvelope(),
      };
      live.set(name, hold);
      const { accumulator, envelope } = hold;
      envelope.add(amps);
      series.push({
        name,
        amplitudesDbm: accumulator.apply(traceMode, amps).slice(),
      });
    }
    // a curve the adapter stopped sending takes its hold with it
    this.seriesHolds = live;
    return series;
  }

  // once per configuration, not once per sweep
  #warnSeries(describe) {
    if (this.warnedSeries) return;
    this.warnedSeries = true;
    this.log('warn', describe());
  }

  async shutdown() {
    this.pending = null;
    this.#releaseWaiters();
    if (!this.sweeping) return;
    this.sweeping = false;
    try {
      const adapter = await this.ensureAdapter();
      await adapter.stopSweep();
    } catch (err) {
      this.log(
        'warn',
        `stopSweep during shutdown failed: ${err?.message || err}`
      );
    }
  }
}
