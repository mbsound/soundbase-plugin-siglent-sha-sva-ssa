// The Siglent SHA850A and SHA860A handheld analyzers and the SVA1000X bench
// analyzers, in spectrum analyzer mode, over the LAN port.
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

import { Vxi11Client } from './vxi11.js';
import { ScpiSocketClient, DEFAULT_SCPI_PORT } from './scpi-socket.js';

export const MODEL_PATTERN = /^(SHA8[56][12]A|SVA10(15|32|75)X?)$/i;
export const MIN_FREQUENCY_HZ = 9_000;
/** Rated frequency range of each supported model. */
export const MAX_FREQUENCY_HZ = {
  SHA851A: 3_600_000_000,
  SHA852A: 7_500_000_000,
  SHA861A: 3_600_000_000,
  SHA862A: 7_500_000_000,
  SVA1015X: 1_500_000_000,
  SVA1032X: 3_200_000_000,
  SVA1075X: 7_500_000_000,
};

/** "sva1015" and "SVA1015X" are the same model; the name used everywhere is the latter. */
export function normalizeModel(model) {
  const name = String(model ?? '').trim().toUpperCase();
  return /^SVA10(15|32|75)$/.test(name) ? `${name}X` : name;
}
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

/** What differs between the handheld SHA units and the bench SVA1000X. */
const SHA_PROFILE = Object.freeze({
  family: 'SHA',
  fixedPointCount: null,
  rbwHz: RBW_HZ,
  vbwHz: VBW_HZ,
  minRefLevelDbm: MIN_REF_LEVEL_DBM,
  maxRefLevelDbm: MAX_REF_LEVEL_DBM,
  maxAttenuationDb: MAX_ATTENUATION_DB,
  attenuationStepDb: ATTENUATION_STEP_DB,
  /** what :INST:MEAS is set to for a plain swept spectrum */
  plainMeasurement: 'SA',
  /** the manual says :TRAC:TYPE, the LabVIEW driver :TRAC:MODE: send both */
  traceTypeCommands: [':TRAC1:MODE WRIT', ':TRAC1:TYPE WRIT'],
});
const SVA_PROFILE = Object.freeze({
  family: 'SVA',
  fixedPointCount: 751,
  rbwHz: RBW_HZ.filter((hz) => hz <= 1e6),
  vbwHz: VBW_HZ.filter((hz) => hz <= 1e6),
  minRefLevelDbm: -100,
  maxRefLevelDbm: 30,
  maxAttenuationDb: 51,
  attenuationStepDb: 1,
  plainMeasurement: 'OFF',
  traceTypeCommands: [':TRAC1:MODE WRIT'],
});

export function profileFor(model) {
  return normalizeModel(model).startsWith('SVA') ? SVA_PROFILE : SHA_PROFILE;
}
export const SWEEP_RULES = ['normal', 'accuracy'];
export const CONNECTIONS = ['auto', 'socket', 'vxi11'];

const SETTLE_TIMEOUT_MS = 8_000;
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
  return MAX_FREQUENCY_HZ[normalizeModel(model)] ?? DEFAULT_MAX_FREQUENCY_HZ;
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

  async #queryNumber(command) {
    const reply = await this.#query(command);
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
  async prepare() {
    // the SHA850A is also a cable tester, VNA and modulation analyzer; none of
    // the commands below mean anything outside spectrum analyzer mode
    // No *OPC? anywhere in this driver: the firmware history lists "SCPI
    // freeze caused by *OPC? query" as fixed only in 1.8R4 (2024-12-19), so on
    // older firmware it can hang the unit's remote control. Settings are
    // confirmed by reading them back instead.
    const mode = (await this.#query(':INST?')).toUpperCase();
    if (mode !== 'SA') {
      await this.#write(':INST SA');
      await this.#waitFor(':INST?', 'SA', MODE_SWITCH_TIMEOUT_MS);
    }
    // a plain swept spectrum reads SA on the SHA units and OFF on the SVA1000X
    const plain = ['SA', 'OFF'];
    const measurement = (await this.#query(':INST:MEAS?')).toUpperCase();
    if (!plain.includes(measurement)) {
      await this.#write(`:INST:MEAS ${this.profile.plainMeasurement}`);
      await this.#waitFor(':INST:MEAS?', plain, MODE_SWITCH_TIMEOUT_MS);
    }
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
      return Math.round(await this.#queryNumber('*ESR?'));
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
  async setFrequencyRange(startHz, stopHz) {
    const max = maxFrequencyFor(this.identity?.model);
    let start = clamp(Math.round(startHz), MIN_FREQUENCY_HZ, max);
    let stop = clamp(Math.round(stopHz), MIN_FREQUENCY_HZ, max);
    if (stop - start < MIN_SPAN_HZ) {
      stop = Math.min(max, start + MIN_SPAN_HZ);
      start = stop - MIN_SPAN_HZ;
    }
    // widen first, so start is never momentarily above stop
    if (stop > (await this.#queryNumber(':FREQ:STOP?'))) {
      await this.#write(`:FREQ:STOP ${stop}`);
      await this.#write(`:FREQ:STAR ${start}`);
    } else {
      await this.#write(`:FREQ:STAR ${start}`);
      await this.#write(`:FREQ:STOP ${stop}`);
    }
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
