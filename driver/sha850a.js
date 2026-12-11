// Siglent spectrum analyzers in spectrum analyzer mode, over the LAN port:
// the SHA850A and SHA860A handhelds, the SSA5000A, and the SSA3000X,
// SSA3000X Plus, SSA3000X-R and SVA1000X bench analyzers. The models, and what
// differs between them, are in MODELS and FAMILIES below.
//
// This file knows the instrument's SCPI dialect; it knows nothing about
// SoundBase. adapter.js translates between the two.
//
// STATUS: NOT YET RUN AGAINST A REAL UNIT.
//
// The commands follow Siglent's own LabVIEW instrument driver for this family
// ("Siglent SSA Series", rev 1.1, 12/2023), whose readme lists the SHA850A as
// supported. Where that driver has no command for something, the
// SHA850A user manual (EN01D) is used instead, and that is said below.
// The SHA860A manual (EN01B) and the 1.6R10 firmware command registrations
// match the relevant spectrum-analyzer controls. Its trace handler accepts
// the same trace-number argument as the SHA850A firmware.
//
//   - Transport: the manual offers VXI-11 and a raw SCPI socket on TCP 5025
//     (9.2.2). Siglent's PC software opens TCPIP0::<ip>::INSTR, which is
//     VXI-11, so 'auto' tries VXI-11 first.
//   - While SoundBase is scanning the analyzer sweeps continuously
//     (:INIT:CONT ON); when SoundBase stops, so does the analyzer
//     (:INIT:CONT OFF). Removing the device turns sweeping back on for whoever
//     picks the unit up. Traces are read as they stand with `:TRAC? 1`, about
//     once per sweep time. After a settings change `:INIT` restarts the sweep, and the first
//     trace is read one sweep time later so it is not a mix of old and new.
//     UNVERIFIED: that `:INIT` restarts a continuous sweep on this unit.
//   - Error check: `*ESR?`, as the LabVIEW driver's Error Query does. The
//     manual lists no :SYSTem:ERRor?. An unknown query on a raw socket never
//     answers, so every setting is also read back; the readback is the truth.
//   - From the LabVIEW driver: :FREQ:STAR/STOP, :BWID:RES[:AUTO],
//     :BWID:VID[:AUTO], :DISP:WIND:TRAC:Y:SCAL:RLEV, :POW:ATT[:AUTO],
//     :POW:GAIN, :DET:TRAC1, :SWE:SPE, :SWE:TIME:AUTO, :INIT:CONT, :INIT,
//     :UNIT:POW, :INST:MEAS, :TRAC? 1, *IDN?, *CLS, *ESR?. Its *OPC? is
//     deliberately not used: see prepare().
//   - From the manual only: :INST / :INST? (the SHA850A is also a cable
//     tester and VNA), :SWE:POIN (201-10001, 3.3.1), :FORM ASC, :TRAC1:TYPE,
//     and the query form of each setting.
//   - UNVERIFIED: the exact text of query replies (plain numbers, exponent
//     form, or with a unit). Replies are parsed leniently for that reason.
//   - In FFT sweeps the unit "may output fewer points than requested"
//     (3.3.1), so a trace can be shorter than asked for.
//   - RBW and VBW are a 1-3-10 ladder from 1 Hz to 10 MHz (3.2); we snap on a
//     log scale first and send exact ladder values.
//   - The attenuator is 0-50 dB in 2 dB steps (3.4.2).
//   - Detectors: POS, NEG, SAMP, AVER, NORMAL.
//
// SVA1000X (SVA1015X, SVA1032X, SVA1075X). Same LabVIEW driver; the
// differences are from Siglent's programming guide PG0703P_E02B and are
// carried by the SVA profile below:
//   - 751 sweep points, fixed. Spectrum analyzer mode has no :SWE:POIN.
//   - RBW and VBW ladders stop at 1 MHz.
//   - Attenuator 0-51 dB in 1 dB steps; reference level -100 to +30 dBm.
//   - :INST:MEAS reads OFF, not SA, when no measurement is running.
//   - Trace type is :TRAC1:MODE only.
//   - The guide's example identity is "Siglent,SVA1015,...", without the X,
//     so both spellings are accepted.
//   UNVERIFIED on a real SVA, like everything else here.
//
// SSA3000X (SSA3021X, SSA3032X), SSA3000X Plus (SSA3015X/3021X/3032X/3075X
// Plus) and SSA3000X-R (SSA3032X-R, SSA3050X-R, SSA3075X-R): the same bench
// platform as the SVA1000X. Plus and -R share the SVA's programming guide;
// the SSA3000X has its own (PG0703X-E03D), which agrees on every command
// used here. That guide lists the SSA3000X attenuator as 0-50 dB and its RBW
// from 10 Hz, the datasheet 0-51 dB and from 1 Hz; the wider figures are
// used and the analyzer's readback decides.
//
// SSA5000A (SSA5083A, SSA5085A): the handheld platform's command set, from
// its user manual (EN02A): settable 201-10001 points, :TRAC:TYPE,
// :INST:MEAS SA, attenuator "even gears only", reference level -170 to
// +23 dBm. Its spectrum mode is named GPSA. Not in the LabVIEW driver's
// tested list beyond the family name. The SSA5083A can be licensed up to
// 26.5 GHz; it is still treated as 13.6 GHz here.
//
// UNVERIFIED: what the Plus and -R models put in *IDN? (see modelKey).

import { Vxi11Client } from './vxi11.js';
import { ScpiSocketClient, DEFAULT_SCPI_PORT } from './scpi-socket.js';

export const MIN_FREQUENCY_HZ = 9_000;
export const DEFAULT_MAX_FREQUENCY_HZ = 7_500_000_000;
export const MIN_SPAN_HZ = 100;
export const MIN_POINT_COUNT = 201;
export const MAX_POINT_COUNT = 10_001;
export const RBW_HZ = [1, 3, 10, 30, 100, 300, 1e3, 3e3, 1e4, 3e4, 1e5, 3e5, 1e6, 3e6, 1e7];
export const VBW_HZ = [...RBW_HZ];
export const MIN_REF_LEVEL_DBM = -170;
export const MAX_REF_LEVEL_DBM = 23;
export const MIN_ATTENUATION_DB = 0;
export const MAX_ATTENUATION_DB = 50;
export const ATTENUATION_STEP_DB = 2;
export const DETECTORS = ['POS', 'NEG', 'SAMP', 'AVER', 'NORM'];

// Two platforms sit behind the one LabVIEW driver, and they differ in the same
// handful of places. Each family below is one or the other with small changes.
//
// "Handheld platform": SHA850A, SHA860A, SSA5000A. Settable sweep points,
// bandwidths to 10 MHz, :INST:MEAS SA, :TRAC:TYPE (manuals) or :TRAC:MODE
// (LabVIEW driver).
const HANDHELD = Object.freeze({
  fixedPointCount: null,
  maxBandwidthHz: 1e7,
  minRefLevelDbm: MIN_REF_LEVEL_DBM,
  maxRefLevelDbm: MAX_REF_LEVEL_DBM,
  maxAttenuationDb: MAX_ATTENUATION_DB,
  attenuationStepDb: ATTENUATION_STEP_DB,
  /** what :INST is set to for spectrum analysis, and what :INST? may read back */
  mode: 'SA',
  modeReplies: ['SA'],
  /** what :INST:MEAS is set to for a plain swept spectrum */
  plainMeasurement: 'SA',
  /** the manual says :TRAC:TYPE, the LabVIEW driver :TRAC:MODE: send both */
  traceTypeCommands: [':TRAC1:MODE WRIT', ':TRAC1:TYPE WRIT'],
});
// "Bench platform": SSA3000X, SSA3000X Plus, SSA3000X-R, SVA1000X. 751 sweep
// points and no :SWE:POIN in spectrum mode, bandwidths to 1 MHz (3 MHz on some
// models), 1 dB attenuator steps, :INST:MEAS OFF, :TRAC:MODE only.
// (Programming guides PG0703X-E03D and PG0703P_E02B.)
const BENCH = Object.freeze({
  fixedPointCount: 751,
  maxBandwidthHz: 1e6,
  minRefLevelDbm: -100,
  maxRefLevelDbm: 30,
  maxAttenuationDb: 51,
  attenuationStepDb: 1,
  mode: 'SA',
  modeReplies: ['SA'],
  plainMeasurement: 'OFF',
  traceTypeCommands: [':TRAC1:MODE WRIT'],
});

/** family id -> { name, kind (shown in the README), platform differences } */
const FAMILIES = {
  sha850a: { name: 'SHA850A', ...HANDHELD },
  sha860a: { name: 'SHA860A', ...HANDHELD },
  // the SSA5000A manual (EN02A) names its spectrum mode GPSA, not SA
  ssa5000a: { name: 'SSA5000A', ...HANDHELD, mode: 'GPSA', modeReplies: ['GPSA', 'SA'] },
  ssa3000x: { name: 'SSA3000X', ...BENCH },
  'ssa3000x-plus': { name: 'SSA3000X Plus', ...BENCH },
  'ssa3000x-r': { name: 'SSA3000X-R', ...BENCH },
  sva1000x: { name: 'SVA1000X', ...BENCH },
};

/**
 * Every supported model, keyed by its identity with spaces, hyphens and
 * underscores removed and "PLUS" shortened to "P" (see modelKey). `name` is
 * the model as Siglent prints it and as it is shown to the user; `slug` is the
 * model's id in the manifest. Frequency ranges are the datasheets'.
 */
export const MODELS = Object.freeze({
  SHA851A: { name: 'SHA851A', slug: 'sha851a', family: 'sha850a', maxHz: 3.6e9 },
  SHA852A: { name: 'SHA852A', slug: 'sha852a', family: 'sha850a', maxHz: 7.5e9 },
  SHA861A: { name: 'SHA861A', slug: 'sha861a', family: 'sha860a', maxHz: 3.6e9 },
  SHA862A: { name: 'SHA862A', slug: 'sha862a', family: 'sha860a', maxHz: 7.5e9 },
  SVA1015X: { name: 'SVA1015X', slug: 'sva1015x', family: 'sva1000x', maxHz: 1.5e9 },
  SVA1032X: { name: 'SVA1032X', slug: 'sva1032x', family: 'sva1000x', maxHz: 3.2e9 },
  SVA1075X: { name: 'SVA1075X', slug: 'sva1075x', family: 'sva1000x', maxHz: 7.5e9 },
  SSA3021X: { name: 'SSA3021X', slug: 'ssa3021x', family: 'ssa3000x', maxHz: 2.1e9 },
  SSA3032X: { name: 'SSA3032X', slug: 'ssa3032x', family: 'ssa3000x', maxHz: 3.2e9 },
  SSA3015XP: { name: 'SSA3015X Plus', slug: 'ssa3015x-plus', family: 'ssa3000x-plus', maxHz: 1.5e9 },
  SSA3021XP: { name: 'SSA3021X Plus', slug: 'ssa3021x-plus', family: 'ssa3000x-plus', maxHz: 2.1e9 },
  SSA3032XP: { name: 'SSA3032X Plus', slug: 'ssa3032x-plus', family: 'ssa3000x-plus', maxHz: 3.2e9 },
  // the Plus datasheet (DS0703P_E04H) gives the 7.5 GHz model RBW to 3 MHz
  SSA3075XP: { name: 'SSA3075X Plus', slug: 'ssa3075x-plus', family: 'ssa3000x-plus', maxHz: 7.5e9, maxBandwidthHz: 3e6 },
  // Siglent lists the X-R series as RBW 1 Hz to 3 MHz
  SSA3032XR: { name: 'SSA3032X-R', slug: 'ssa3032x-r', family: 'ssa3000x-r', maxHz: 3.2e9, maxBandwidthHz: 3e6 },
  SSA3050XR: { name: 'SSA3050X-R', slug: 'ssa3050x-r', family: 'ssa3000x-r', maxHz: 5.0e9, maxBandwidthHz: 3e6 },
  SSA3075XR: { name: 'SSA3075X-R', slug: 'ssa3075x-r', family: 'ssa3000x-r', maxHz: 7.5e9, maxBandwidthHz: 3e6 },
  SSA5083A: { name: 'SSA5083A', slug: 'ssa5083a', family: 'ssa5000a', maxHz: 13.6e9 },
  SSA5085A: { name: 'SSA5085A', slug: 'ssa5085a', family: 'ssa5000a', maxHz: 26.5e9 },
});

/**
 * An identity's model reduced to a MODELS key. Nobody has seen what the Plus
 * and -R units actually report, so "SSA3032X Plus", "SSA3032X-Plus",
 * "SSA3032XP" and "SSA3032X_PLUS" all land on SSA3032XP; and the programming
 * guides' example identities drop the X ("SVA1015", "SSA3032"), so a bare
 * four-digit SVA10xx or SSA30xx gets it back.
 */
export function modelKey(model) {
  let key = String(model ?? '').toUpperCase().replace(/[\s_-]+/g, '').replace(/PLUS$/, 'P');
  if (/^(SVA10|SSA30)\d\d$/.test(key)) key += 'X';
  return key;
}

/** The MODELS entry for an identity's model, or undefined if it is not one of ours. */
export function modelInfo(model) {
  const info = MODELS[modelKey(model)];
  return info ? { ...info, familyName: FAMILIES[info.family].name } : undefined;
}

export const isSupportedModel = (model) => Boolean(MODELS[modelKey(model)]);

/** The model as Siglent prints it ("SSA3032X Plus"), or the text unchanged if unknown. */
export function normalizeModel(model) {
  return MODELS[modelKey(model)]?.name ?? String(model ?? '').trim();
}

const PROFILES = new Map();
/** Limits and command differences for a model; an unknown one gets the handheld platform. */
export function profileFor(model) {
  const key = modelKey(model);
  if (!PROFILES.has(key)) {
    const info = MODELS[key];
    const { name, ...platform } = FAMILIES[info?.family ?? 'sha850a'];
    const maxBandwidthHz = info?.maxBandwidthHz ?? platform.maxBandwidthHz;
    PROFILES.set(
      key,
      Object.freeze({
        ...platform,
        family: info?.family ?? 'sha850a',
        familyName: name,
        rbwHz: RBW_HZ.filter((hz) => hz <= maxBandwidthHz),
        vbwHz: VBW_HZ.filter((hz) => hz <= maxBandwidthHz),
      })
    );
  }
  return PROFILES.get(key);
}
export const SWEEP_RULES = ['normal', 'accuracy'];
export const CONNECTIONS = ['auto', 'socket', 'vxi11'];

const SETTLE_TIMEOUT_MS = 8_000;
const ESR_TIMEOUT_MS = 1_500;
/** Changing mode reloads the instrument's application. */
const MODE_SWITCH_TIMEOUT_MS = 30_000;

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Nearest value in a 1-3-10 ladder, compared on a log scale. */
export function snapToLadder(hz, ladder = RBW_HZ) {
  const target = Math.log10(clamp(hz, ladder[0], ladder[ladder.length - 1]));
  return ladder.reduce((best, candidate) =>
    Math.abs(Math.log10(candidate) - target) <
    Math.abs(Math.log10(best) - target)
      ? candidate
      : best
  );
}

export function maxFrequencyFor(model) {
  return MODELS[modelKey(model)]?.maxHz ?? DEFAULT_MAX_FREQUENCY_HZ;
}

const UNIT_SCALE = { HZ: 1, KHZ: 1e3, MHZ: 1e6, GHZ: 1e9, S: 1, MS: 1e-3, US: 1e-6, KS: 1e3 };

/** "1000000", "1.000000E+06", "1 MHz" and "5 ms" all mean what they say. */
export function parseNumber(reply) {
  const m = /^\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*([a-zA-Z]*)/.exec(reply ?? '');
  if (!m) return NaN;
  return Number(m[1]) * (UNIT_SCALE[m[2].toUpperCase()] ?? 1);
}

const RULE_TO_SCPI = { normal: 'NORM', accuracy: 'ACCU' };
const DETECTOR_TO_SCPI = { POS: 'POS', NEG: 'NEG', SAMP: 'SAMP', AVER: 'AVER', NORM: 'NORMAL' };

export class SHA850A {
  #link = null;
  #noEsr = false;

  /**
   * `connection` is 'socket', 'vxi11' or 'auto' (VXI-11, then socket).
   * `port` overrides 5025 for the socket and the port mapper for VXI-11.
   */
  constructor({ host, port = null, connection = 'auto', connectTimeoutMs, ioTimeoutMs } = {}) {
    this.host = host;
    this.port = port;
    this.connection = CONNECTIONS.includes(connection) ? connection : 'auto';
    this.connectTimeoutMs = connectTimeoutMs ?? 3_000;
    this.ioTimeoutMs = ioTimeoutMs ?? 5_000;
    this.identity = null;
    /** 'socket' or 'vxi11', once connected */
    this.transport = null;
    /** set by the owner; called when the transport dies unprompted */
    this.onFatal = null;
  }

  get connected() {
    return !!this.#link?.connected;
  }

  /** The limits and command differences of the connected model's family. */
  get profile() {
    return profileFor(this.identity?.model);
  }

  // -- connection ------------------------------------------------------------

  async connect() {
    const kinds = this.connection === 'auto' ? ['vxi11', 'socket'] : [this.connection];
    const failures = [];
    for (const kind of kinds) {
      try {
        await this.#connectOver(kind);
        return;
      } catch (err) {
        failures.push(`${kind === 'socket' ? 'SCPI socket' : 'VXI-11'}: ${err.message}`);
      }
    }
    throw new Error(failures.join('; '));
  }

  async #connectOver(kind) {
    const options = {
      host: this.host,
      connectTimeoutMs: this.connectTimeoutMs,
      ioTimeoutMs: this.ioTimeoutMs,
    };
    const link =
      kind === 'socket'
        ? new ScpiSocketClient({ ...options, port: this.port ?? DEFAULT_SCPI_PORT })
        : new Vxi11Client({ ...options, port: this.port });
    await link.connect();
    this.#link = link;
    try {
      if (kind === 'vxi11') await link.clear();
      this.identity = await this.#identify();
    } catch (err) {
      await this.close();
      throw err;
    }
    this.transport = kind;
    // only once it has proved itself: a failed attempt in 'auto' is not fatal
    link.onFatal = (err) => this.onFatal?.(err);
  }

  async #identify() {
    const reply = await this.#link.query('*IDN?', { timeoutMs: this.ioTimeoutMs });
    const [manufacturer, model, serial, firmware] = reply.split(',').map((s) => s.trim());
    if (!model) {
      throw new Error(
        `${this.host} answered *IDN? with "${reply}", which is not an instrument identity`
      );
    }
    return { manufacturer, model: normalizeModel(model), serial, firmware };
  }

  /**
   * Hand the front panel back, so the analyzer does not sit showing its
   * remote-control lock until someone presses Esc. Siglent documents no SCPI
   * command for this; VXI-11 has a call for it (device_local), the same one
   * VISA sends. Resolves true when the analyzer accepted it, false when this
   * connection has no way to ask (the SCPI socket). UNVERIFIED on hardware.
   */
  async releaseToLocal() {
    const link = this.#link;
    if (!link?.connected || this.transport !== 'vxi11') return false;
    await link.local();
    return true;
  }

  /** Drop the connection. Never throws. */
  async close() {
    const link = this.#link;
    this.#link = null;
    if (link) await link.close().catch(() => {});
  }

  // -- primitives ------------------------------------------------------------

  #require() {
    if (!this.#link?.connected) {
      throw new Error(`no connection to the analyzer at ${this.host}`);
    }
    return this.#link;
  }

  async #write(command) {
    await this.#require().write(command);
  }

  async #query(command, timeoutMs = this.ioTimeoutMs) {
    const link = this.#require();
    try {
      return await link.query(command, { timeoutMs });
    } catch (err) {
      // an unanswered query must not leave a late reply for the next one
      if (link.connected) await link.clear().catch(() => {});
      throw err;
    }
  }

  async #queryNumber(command, timeoutMs) {
    const reply = await this.#query(command, timeoutMs);
    const value = parseNumber(reply);
    if (!Number.isFinite(value)) {
      throw new Error(`${command} answered "${reply}", not a number`);
    }
    return value;
  }

  async #queryBool(command) {
    const reply = (await this.#query(command)).toUpperCase();
    return reply === '1' || reply === 'ON';
  }

  // -- instrument state ------------------------------------------------------

  /**
   * Put the instrument into the state the sweep loop relies on. Narrow on
   * purpose: spectrum analyzer mode, ASCII traces in dBm, trace 1 in
   * clear-write, sweep time coupled. Whether it is sweeping is
   * setContinuous(). Frequency, amplitude and bandwidth settings are left
   * alone until asked for.
   */
  async prepare({ beforeChanges } = {}) {
    // the SHA850A is also a cable tester, VNA and modulation analyzer; none of
    // the commands below mean anything outside spectrum analyzer mode
    // No *OPC? anywhere in this driver: the firmware history lists "SCPI
    // freeze caused by *OPC? query" as fixed only in 1.8R4 (2024-12-19), so on
    // older firmware it can hang the unit's remote control. Settings are
    // confirmed by reading them back instead.
    const { mode: spectrumMode, modeReplies } = this.profile;
    const mode = (await this.#query(':INST?')).toUpperCase();
    if (!modeReplies.includes(mode)) {
      await this.#write(`:INST ${spectrumMode}`);
      await this.#waitFor(':INST?', modeReplies, MODE_SWITCH_TIMEOUT_MS);
    }
    // a plain swept spectrum reads SA on the handheld platform and OFF on the bench one
    const plain = ['SA', 'OFF'];
    const measurement = (await this.#query(':INST:MEAS?')).toUpperCase();
    if (!plain.includes(measurement)) {
      await this.#write(`:INST:MEAS ${this.profile.plainMeasurement}`);
      await this.#waitFor(':INST:MEAS?', plain, MODE_SWITCH_TIMEOUT_MS);
    }
    // in the right mode, and nothing of the user's changed yet
    await beforeChanges?.();
    await this.#write(':FORM ASC');
    await this.#write(':UNIT:POW DBM');
    // clear-write: the LabVIEW driver spells it :TRAC:MODE, the SHA850A manual
    // :TRAC:TYPE. The SHA units are sent both; the one the unit does not know
    // is a command error that the *CLS below wipes.
    for (const command of this.profile.traceTypeCommands) await this.#write(command);
    await this.#write(':SWE:TIME:AUTO ON');
    await this.#write('*CLS');
    // one answered query proves the writes above were all taken in
    await this.#waitFor(':UNIT:POW?', 'DBM', SETTLE_TIMEOUT_MS);
  }

  /**
   * Ask `command` until the answer is `want` (or one of them). The unit may be
   * silent for a while as it changes mode, so an unanswered ask is tried again.
   */
  async #waitFor(command, want, timeoutMs) {
    const wanted = [].concat(want);
    const deadline = Date.now() + timeoutMs;
    let last = 'no answer';
    for (;;) {
      try {
        const reply = await this.#query(command, Math.min(this.ioTimeoutMs, timeoutMs));
        last = `"${reply}"`;
        if (wanted.includes(reply.toUpperCase())) return;
      } catch (err) {
        last = err.message;
        if (!this.#link?.connected) throw err;
      }
      if (Date.now() >= deadline) {
        throw new Error(`${command} never read ${wanted.join(' or ')} (last: ${last})`);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  /**
   * Sweeping on or off: the LabVIEW driver's Configure Sweep. On, the analyzer
   * sweeps continuously on its own; off, it finishes the sweep it is in and
   * holds.
   */
  async setContinuous(on) {
    await this.#write(`:INIT:CONT ${on ? 'ON' : 'OFF'}`);
  }

  /**
   * Start a fresh sweep, so the next full trace is all from the present
   * settings. The LabVIEW driver's Initiate. The analyzer keeps sweeping.
   */
  async restartSweep() {
    await this.#write(':INIT');
  }

  /**
   * The LabVIEW driver's Error Query: the standard event register, which
   * reading clears. Bit 5 (32) is a command the unit did not understand,
   * bit 4 (16) one it could not carry out. `null` if the unit does not answer.
   */
  async readEventStatus() {
    if (this.#noEsr) return null;
    try {
      // a unit without *ESR? never answers; do not hold a settings change up
      // for the full I/O timeout finding that out
      return Math.round(await this.#queryNumber('*ESR?', Math.min(this.ioTimeoutMs, ESR_TIMEOUT_MS)));
    } catch {
      this.#noEsr = true; // do not pay the timeout again
      return null;
    }
  }

  async getFrequencyRange() {
    return {
      startHz: await this.#queryNumber(':FREQ:STAR?'),
      stopHz: await this.#queryNumber(':FREQ:STOP?'),
    };
  }

  /** Set start/stop and return what the instrument settled on. */
  async setFrequencyRange(startHz, stopHz, { check } = {}) {
    const max = maxFrequencyFor(this.identity?.model);
    let start = clamp(Math.round(startHz), MIN_FREQUENCY_HZ, max);
    let stop = clamp(Math.round(stopHz), MIN_FREQUENCY_HZ, max);
    if (stop - start < MIN_SPAN_HZ) {
      stop = Math.min(max, start + MIN_SPAN_HZ);
      start = stop - MIN_SPAN_HZ;
    }
    // Send only the edge that is changing. A real SVA1015X flagged an
    // execution error on every frequency apply, including ones that re-sent
    // the range it already had; `check` (if given) says which edge, so the
    // log can name it.
    const now = await this.getFrequencyRange();
    const setStart = async () => {
      if (Math.round(now.startHz) === start) return;
      await this.#write(`:FREQ:STAR ${start}`);
      await check?.(`start frequency ${start} Hz`);
    };
    const setStop = async () => {
      if (Math.round(now.stopHz) === stop) return;
      await this.#write(`:FREQ:STOP ${stop}`);
      await check?.(`stop frequency ${stop} Hz`);
    };
    // widen first, so start is never momentarily above stop
    if (stop > now.stopHz) {
      await setStop();
      await setStart();
    } else {
      await setStart();
      await setStop();
    }
    if (Math.round(now.startHz) === start && Math.round(now.stopHz) === stop) return now;
    return this.getFrequencyRange();
  }

  /** Returns the point count the instrument settled on. */
  async setPointCount(count) {
    if (this.profile.fixedPointCount) return this.profile.fixedPointCount;
    const want = clamp(Math.round(count), MIN_POINT_COUNT, MAX_POINT_COUNT);
    await this.#write(`:SWE:POIN ${want}`);
    return this.getPointCount();
  }

  async getPointCount() {
    if (this.profile.fixedPointCount) return this.profile.fixedPointCount;
    return Math.round(await this.#queryNumber(':SWE:POIN?'));
  }

  /** `null` couples RBW to span. Returns { rbwHz, auto }. */
  async setRbw(hz) {
    if (hz === null || hz === undefined) {
      await this.#write(':BWID:RES:AUTO ON');
    } else {
      await this.#write(':BWID:RES:AUTO OFF');
      await this.#write(`:BWID:RES ${snapToLadder(hz, this.profile.rbwHz)}`);
    }
    return {
      rbwHz: await this.#queryNumber(':BWID:RES?'),
      auto: await this.#queryBool(':BWID:RES:AUTO?'),
    };
  }

  /** `null` couples VBW to RBW. Returns { vbwHz, auto }. */
  async setVbw(hz) {
    if (hz === null || hz === undefined) {
      await this.#write(':BWID:VID:AUTO ON');
    } else {
      await this.#write(':BWID:VID:AUTO OFF');
      await this.#write(`:BWID:VID ${snapToLadder(hz, this.profile.vbwHz)}`);
    }
    return {
      vbwHz: await this.#queryNumber(':BWID:VID?'),
      auto: await this.#queryBool(':BWID:VID:AUTO?'),
    };
  }

  async setRefLevel(dbm) {
    const { minRefLevelDbm, maxRefLevelDbm } = this.profile;
    const value = clamp(Number(dbm), minRefLevelDbm, maxRefLevelDbm);
    await this.#write(`:DISP:WIND:TRAC:Y:SCAL:RLEV ${value.toFixed(2)}`);
    return this.getRefLevel();
  }

  async getRefLevel() {
    return this.#queryNumber(':DISP:WIND:TRAC:Y:SCAL:RLEV?');
  }

  /** `'auto'` couples attenuation to the reference level. Returns { db, auto }. */
  async setAttenuation(value) {
    if (value === 'auto' || value === null || value === undefined) {
      await this.#write(':POW:ATT:AUTO ON');
    } else {
      const { attenuationStepDb: step, maxAttenuationDb } = this.profile;
      const stepped = Math.round(Number(value) / step) * step;
      const db = clamp(stepped || 0, MIN_ATTENUATION_DB, maxAttenuationDb);
      await this.#write(':POW:ATT:AUTO OFF');
      await this.#write(`:POW:ATT ${db}`);
    }
    return this.getAttenuation();
  }

  async getAttenuation() {
    return {
      db: await this.#queryNumber(':POW:ATT?'),
      auto: await this.#queryBool(':POW:ATT:AUTO?'),
    };
  }

  async getPreamp() {
    return this.#queryBool(':POW:GAIN?');
  }

  async setPreamp(on) {
    await this.#write(`:POW:GAIN ${on ? 'ON' : 'OFF'}`);
    return this.getPreamp();
  }

  /** One of DETECTORS. Returns the detector the instrument reports. */
  async setDetector(name) {
    await this.#write(`:DET:TRAC1 ${DETECTOR_TO_SCPI[name] ?? 'POS'}`);
    return this.getDetector();
  }

  async getDetector() {
    const reply = (await this.#query(':DET:TRAC1?')).toUpperCase();
    return DETECTORS.find((d) => reply.startsWith(d)) ?? reply;
  }

  /** 'normal' | 'accuracy': how the auto sweep time is chosen. */
  async setSweepRule(rule) {
    await this.#write(`:SWE:SPE ${RULE_TO_SCPI[rule] ?? RULE_TO_SCPI.normal}`);
    return this.getSweepRule();
  }

  async getSweepRule() {
    const reply = (await this.#query(':SWE:SPE?')).toUpperCase();
    return reply.startsWith('ACC') ? 'accuracy' : 'normal';
  }

  /** The instrument's own figure for one sweep, in milliseconds. */
  async getSweepTimeMs() {
    const seconds = await this.#queryNumber(':SWE:TIME?');
    return Math.max(1, Math.round(seconds * 1000));
  }

  // -- the user's own settings ----------------------------------------------

  /**
   * Everything this driver changes, as the analyzer has it now, so it can be
   * put back when the analyzer is handed back. The idea and the write order
   * are from Ic3burG/soundbase-plugin-siglent-ssa, which checked them on an
   * SSA3021X. Not covered: the instrument mode, the trace's clear-write type
   * and the amplitude unit, which stay as SoundBase needs them.
   */
  async readSettings() {
    const range = await this.getFrequencyRange();
    const settings = {
      startHz: range.startHz,
      stopHz: range.stopHz,
      rbwAuto: await this.#queryBool(':BWID:RES:AUTO?'),
      rbwHz: await this.#queryNumber(':BWID:RES?'),
      vbwAuto: await this.#queryBool(':BWID:VID:AUTO?'),
      vbwHz: await this.#queryNumber(':BWID:VID?'),
      sweepTimeAuto: await this.#queryBool(':SWE:TIME:AUTO?'),
      sweepTimeS: await this.#queryNumber(':SWE:TIME?'),
      preamp: await this.#queryBool(':POW:GAIN?'),
      attenAuto: await this.#queryBool(':POW:ATT:AUTO?'),
      attenDb: await this.#queryNumber(':POW:ATT?'),
      refLevelDbm: await this.getRefLevel(),
      detector: (await this.#query(':DET:TRAC1?')).toUpperCase(),
      sweepSpeed: (await this.#query(':SWE:SPE?')).toUpperCase(),
      continuous: await this.#queryBool(':INIT:CONT?'),
    };
    if (!this.profile.fixedPointCount) settings.pointCount = await this.getPointCount();
    return settings;
  }

  /**
   * Write settings from readSettings() back. Preamp, then attenuation, then
   * reference level, because the analyzer caps the reference level by the
   * other two; continuous sweep last, so nothing restarts mid-change.
   */
  async writeSettings(s) {
    const onOff = (b) => (b ? 'ON' : 'OFF');
    const now = await this.getFrequencyRange();
    const edges = [`:FREQ:STAR ${Math.round(s.startHz)}`, `:FREQ:STOP ${Math.round(s.stopHz)}`];
    // widen first, so start is never momentarily above stop
    if (s.stopHz > now.stopHz) edges.reverse();
    for (const command of edges) await this.#write(command);
    if (s.pointCount && !this.profile.fixedPointCount) await this.#write(`:SWE:POIN ${s.pointCount}`);
    await this.#write(`:BWID:RES:AUTO ${onOff(s.rbwAuto)}`);
    if (!s.rbwAuto) await this.#write(`:BWID:RES ${s.rbwHz}`);
    await this.#write(`:BWID:VID:AUTO ${onOff(s.vbwAuto)}`);
    if (!s.vbwAuto) await this.#write(`:BWID:VID ${s.vbwHz}`);
    await this.#write(`:SWE:SPE ${s.sweepSpeed.startsWith('ACC') ? 'ACCU' : 'NORM'}`);
    await this.#write(`:SWE:TIME:AUTO ${onOff(s.sweepTimeAuto)}`);
    if (!s.sweepTimeAuto && s.sweepTimeS > 0) await this.#write(`:SWE:TIME ${s.sweepTimeS}`);
    await this.#write(`:POW:GAIN ${onOff(s.preamp)}`);
    await this.#write(`:POW:ATT:AUTO ${onOff(s.attenAuto)}`);
    if (!s.attenAuto) await this.#write(`:POW:ATT ${s.attenDb}`);
    await this.#write(`:DISP:WIND:TRAC:Y:SCAL:RLEV ${Number(s.refLevelDbm).toFixed(2)}`);
    if (/^[A-Z]+$/.test(s.detector)) await this.#write(`:DET:TRAC1 ${s.detector}`);
    await this.#write(`:INIT:CONT ${onOff(s.continuous)}`);
    await this.#write('*CLS');
  }

  /**
   * Put settings back, read them again and compare; one more try if anything
   * differs. Resolves with what still differs, in words; empty when all of it
   * took.
   */
  async restoreSettings(s) {
    let differences = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      await this.writeSettings(s);
      differences = settingsDifferences(s, await this.readSettings());
      if (!differences.length) break;
    }
    return differences;
  }

  /** After a hand-back the sweep time may be fixed by hand again; couple it. */
  async takeOver() {
    await this.#write(':SWE:TIME:AUTO ON');
  }

  // -- sweeping --------------------------------------------------------------

  /**
   * Read trace 1 as dBm values, as it stands. The analyzer sweeps
   * continuously and is never stopped or triggered for this: the LabVIEW
   * driver's Fetch Trace, `:TRAC? 1`.
   */
  async readTrace() {
    return parseTrace(await this.#query(':TRAC? 1'));
  }
}

/** What differs between the settings wanted and the settings read, in words. */
export function settingsDifferences(want, got) {
  const out = [];
  const near = (a, b) => Math.abs(a - b) <= 1e-6 * Math.max(Math.abs(a), Math.abs(b), 1);
  const number = (label, a, b, unit) => {
    if (!near(a, b)) out.push(`${label} is ${b} ${unit}, was ${a} ${unit}`);
  };
  const flag = (label, a, b) => {
    if (a !== b) out.push(`${label} is ${b ? 'on' : 'off'}, was ${a ? 'on' : 'off'}`);
  };
  number('start frequency', want.startHz, got.startHz, 'Hz');
  number('stop frequency', want.stopHz, got.stopHz, 'Hz');
  if (want.pointCount) number('points', want.pointCount, got.pointCount, '');
  flag('auto RBW', want.rbwAuto, got.rbwAuto);
  if (!want.rbwAuto) number('RBW', want.rbwHz, got.rbwHz, 'Hz');
  flag('auto VBW', want.vbwAuto, got.vbwAuto);
  if (!want.vbwAuto) number('VBW', want.vbwHz, got.vbwHz, 'Hz');
  flag('auto sweep time', want.sweepTimeAuto, got.sweepTimeAuto);
  if (!want.sweepTimeAuto) number('sweep time', want.sweepTimeS, got.sweepTimeS, 's');
  flag('preamp', want.preamp, got.preamp);
  flag('auto attenuation', want.attenAuto, got.attenAuto);
  if (!want.attenAuto) number('attenuation', want.attenDb, got.attenDb, 'dB');
  number('reference level', want.refLevelDbm, got.refLevelDbm, 'dBm');
  if (want.detector !== got.detector) out.push(`detector is ${got.detector}, was ${want.detector}`);
  if (want.sweepSpeed.slice(0, 3) !== got.sweepSpeed.slice(0, 3)) {
    out.push(`sweep rule is ${got.sweepSpeed}, was ${want.sweepSpeed}`);
  }
  flag('continuous sweep', want.continuous, got.continuous);
  return out;
}

/**
 * An ASCII trace: comma (or space) separated numbers, with or without an
 * IEEE 488.2 `#<n><len>` block header, with or without a trailing comma.
 */
export function parseTrace(reply) {
  let text = String(reply ?? '');
  const header = /^#([1-9])/.exec(text);
  if (header) text = text.slice(2 + Number(header[1]));
  const values = text
    .split(/[,\s]+/)
    .filter(Boolean)
    .map(Number);
  if (values.length < 2 || values.some((v) => !Number.isFinite(v))) {
    throw new Error(
      `trace data was ${String(reply ?? '').length} characters and could not be read as a list of numbers`
    );
  }
  return values;
}

/**
 * Is there an analyzer at this address? For discovery: quick, quiet, never
 * throws. Returns the identity or null.
 */
export async function probe({ host, port = null, connection = 'auto', timeoutMs = 2_000 }) {
  const instrument = new SHA850A({
    host,
    port,
    connection,
    connectTimeoutMs: timeoutMs,
    ioTimeoutMs: timeoutMs,
  });
  try {
    await instrument.connect();
    return { ...instrument.identity, transport: instrument.transport };
  } catch {
    return null;
  } finally {
    await instrument.close();
  }
}
