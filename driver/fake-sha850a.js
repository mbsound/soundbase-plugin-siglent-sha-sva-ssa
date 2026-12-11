// A fake SHA852A (or, with family: 'SVA', an SVA1000X), so the tests run with nothing on the bench. One SCPI state,
// served either as a raw SCPI socket or as a VXI-11 core channel.
//
// It models what the user manual documents, and nothing more: it is NOT a
// record of how a real unit behaves, because none has been tried yet. It
// understands exactly the command spellings driver/sha850a.js sends. Anything
// else gets no reply at all, which is what makes a query hang on the real
// thing.
//
// There is no port mapper for VXI-11 (binding port 111 needs root), so tests
// hand the core port straight to the driver.

import net from 'node:net';
import { RBW_HZ, VBW_HZ, snapToLadder, parseNumber } from './sha850a.js';

const DEVICE_CORE_PROG = 395183;
const CREATE_LINK = 10;
const DEVICE_WRITE = 11;
const DEVICE_READ = 12;
const DEVICE_CLEAR = 15;
const DEVICE_LOCAL = 17;
const DESTROY_LINK = 23;
const REASON_END = 4;
const ERR_IO_TIMEOUT = 15;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function startFakeSHA850A({
  transport = 'socket',
  port = 0,
  sweepDelayMs = 20,
  identity = 'Siglent Technologies,SHA852A,SHA8A0000000000,1.2.3.4',
  maxFrequencyHz = 7_500_000_000,
  /**
   * 'SHA' models the handheld platform (SHA850A, SHA860A, SSA5000A); 'SVA' the
   * bench platform (SVA1000X, SSA3000X, SSA3000X Plus, SSA3000X-R) per its
   * programming guides.
   */
  family = 'SHA',
  /** what this unit calls spectrum analyzer mode: 'GPSA' on an SSA5000A */
  spectrumMode = 'SA',
  /** widest RBW/VBW; 3 MHz on the 7.5 GHz Plus and the X-R models */
  maxBandwidthHz = null,
} = {}) {
  const sva = family === 'SVA';
  const state = {
    identity,
    maxFrequencyHz,
    /** what differs on an SVA1000X: fixed 751 points, tighter ladders, other limits */
    limits: sva
      ? { fixedPoints: true, maxBwHz: maxBandwidthHz ?? 1e6, minRef: -100, maxRef: 30, maxAtten: 51, attenStep: 1 }
      : { fixedPoints: false, maxBwHz: maxBandwidthHz ?? 1e7, minRef: -170, maxRef: 23, maxAtten: 50, attenStep: 2 },
    spectrumMode,
    plainMeasurement: sva ? 'OFF' : 'SA',
    traceTypeHeader: sva ? 'TRAC1:MODE' : 'TRAC1:TYPE',
    mode: spectrumMode,
    measurement: sva ? 'OFF' : 'SA',
    continuous: true,
    startHz: 0,
    stopHz: maxFrequencyHz,
    points: 751,
    pointCountReadback: null,
    rbwHz: 1_000_000,
    rbwAuto: true,
    vbwHz: 1_000_000,
    vbwAuto: true,
    refLevelDbm: 0,
    attenDb: 20,
    attenAuto: true,
    preamp: false,
    detector: 'POS',
    sweepSpeed: 'NORM',
    sweepTimeAuto: false,
    format: 'REAL',
    unit: 'DBMV',
    traceType: 'MAXH',
    sweepDelayMs,
    /** standard event register: bit 5 (32) is set by an unknown command */
    esr: 0,
    /** true: no reply to anything, as when the unit hangs or the cable is pulled */
    silent: false,
    /** canonical headers (e.g. '*ESR') this unit never answers */
    ignores: [],
    /** how long this unit takes to answer a query, and a trace query, in ms */
    queryDelayMs: 0,
    traceDelayMs: 0,
    /** canonical headers (e.g. 'SWE:SPE') this unit answers with an execution error */
    refuses: [],
    opcQueries: 0,
    /** true while the front panel is locked out by remote control */
    remote: false,
    localCalls: 0,
    /** set to make this unit refuse device_local, as one without it would */
    noLocal: false,
    restartCount: 0,
    /** when the sweep restarted by the last :INIT will be complete */
    freshAt: 0,
    traceReads: 0,
    /** traces read before a restarted sweep had time to finish */
    staleReads: 0,
    /** set to a number to return that many points whatever was asked, as an FFT sweep may */
    tracePoints: null,
    /** amplitudes for the next trace; replace to shape the spectrum */
    // a noise floor is never the same twice, so neither is this
    trace: (i, n) =>
      -100 + Math.sin(i / 7) * 2 + (Math.random() - 0.5) * 0.4 + (i === Math.floor(n / 2) ? 60 : 0),
    /**
     * Set to a number of milliseconds to behave as a real SVA1015X was seen
     * to: a sweep takes this long whatever :SWE:TIME? says, the trace only
     * changes when a sweep completes, and asking for the trace (like :INIT)
     * starts the sweep over.
     */
    realSweepMs: null,
    sweepStartedAt: 0,
    heldTrace: null,
    sweepsCompleted: 0,
    commandLog: [],
  };

  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    if (transport === 'vxi11') serveVxi11(socket, state);
    else serveSocket(socket, state);
  });

  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

  return {
    port: server.address().port,
    state,
    dropConnections() {
      for (const socket of sockets) socket.destroy();
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/**
 * A stand-in for an instrument's port mapper on UDP: answers a GETPORT for the
 * VXI-11 core program with `corePort`, as a real unit answers the discovery
 * broadcast. Binds any free port, since the real one (111) needs root.
 */
export async function startFakePortmap({ corePort }) {
  const dgram = await import('node:dgram');
  const socket = dgram.createSocket('udp4');
  const state = { calls: 0, corePort };
  socket.on('message', (msg, rinfo) => {
    if (msg.length < 56 || msg.readUInt32BE(40) !== DEVICE_CORE_PROG) return;
    state.calls += 1;
    const reply = Buffer.alloc(28);
    // xid, REPLY, MSG_ACCEPTED, verf flavor, verf length, accept_stat SUCCESS, port
    [msg.readUInt32BE(0), 1, 0, 0, 0, 0, state.corePort].forEach((v, i) => reply.writeUInt32BE(v >>> 0, i * 4));
    socket.send(reply, rinfo.port, rinfo.address);
  });
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return {
    port: socket.address().port,
    state,
    close: () => new Promise((resolve) => socket.close(resolve)),
  };
}

// --- raw SCPI socket --------------------------------------------------------

function serveSocket(socket, state) {
  let input = '';
  let chain = Promise.resolve();
  socket.on('data', (chunk) => {
    input += chunk.toString('latin1');
    let index;
    while ((index = input.indexOf('\n')) >= 0) {
      const line = input.slice(0, index);
      input = input.slice(index + 1);
      chain = chain.then(async () => {
        const out = await runLine(line, state);
        if (out !== undefined && !socket.destroyed) socket.write(`${out}\n`, 'latin1');
      });
    }
  });
}

/** One program message: `;`-separated commands, replies joined the same way. */
async function runLine(line, state) {
  const replies = [];
  for (const command of line.split(';')) {
    const out = await execute(command.trim(), state);
    if (out === undefined) continue;
    // a real unit takes a few milliseconds to answer, and longer for a trace
    const delay = /^:?TRAC/i.test(command.trim()) ? state.traceDelayMs : state.queryDelayMs;
    if (delay > 0) await sleep(delay);
    replies.push(out);
  }
  return replies.length ? replies.join(';') : undefined;
}

// --- VXI-11 -----------------------------------------------------------------

function serveVxi11(socket, state) {
  const session = { input: '', output: [], chain: Promise.resolve() };
  let buffered = Buffer.alloc(0);
  let fragments = [];
  socket.on('data', (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    for (;;) {
      if (buffered.length < 4) return;
      const header = buffered.readUInt32BE(0);
      const length = header & 0x7fffffff;
      if (buffered.length < 4 + length) return;
      fragments.push(buffered.subarray(4, 4 + length));
      buffered = buffered.subarray(4 + length);
      if (header & 0x80000000) {
        const message = Buffer.concat(fragments);
        fragments = [];
        handleCall(message, session, state, socket).catch(() => {});
      }
    }
  });
}

function readCall(message) {
  let o = 0;
  const u32 = () => {
    const v = message.readUInt32BE(o);
    o += 4;
    return v;
  };
  const opaque = () => {
    const len = u32();
    const v = message.subarray(o, o + len);
    o += len + ((4 - (len % 4)) % 4);
    return v;
  };
  const xid = u32();
  const msgType = u32();
  u32(); // rpc version
  const program = u32();
  u32(); // program version
  const procedure = u32();
  u32();
  opaque(); // cred
  u32();
  opaque(); // verf
  return {
    xid,
    msgType,
    program,
    procedure,
    u32,
    opaque,
    i32: () => {
      const v = message.readInt32BE(o);
      o += 4;
      return v;
    },
  };
}

function reply(socket, xid, acceptStat, results = Buffer.alloc(0)) {
  const head = Buffer.alloc(24);
  head.writeUInt32BE(xid, 0);
  head.writeUInt32BE(1, 4);
  head.writeUInt32BE(acceptStat, 20);
  const body = Buffer.concat([head, results]);
  const marker = Buffer.alloc(4);
  marker.writeUInt32BE((0x80000000 | body.length) >>> 0, 0);
  if (!socket.destroyed) socket.write(Buffer.concat([marker, body]));
}

const ints = (...values) => {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => b.writeInt32BE(v | 0, i * 4));
  return b;
};

const opaque = (buf) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(buf.length, 0);
  const pad = Buffer.alloc((4 - (buf.length % 4)) % 4);
  return Buffer.concat([len, buf, pad]);
};

async function handleCall(message, session, state, socket) {
  const call = readCall(message);
  if (call.msgType !== 0 || call.program !== DEVICE_CORE_PROG) {
    reply(socket, call.xid, 1);
    return;
  }
  switch (call.procedure) {
    case CREATE_LINK:
      reply(socket, call.xid, 0, ints(0, 1, 0, 4096));
      return;
    case DEVICE_WRITE: {
      state.remote = true;
      call.i32();
      call.u32();
      call.u32();
      call.u32();
      const data = call.opaque();
      session.input += data.toString('latin1');
      let index;
      while ((index = session.input.indexOf('\n')) >= 0) {
        const line = session.input.slice(0, index);
        session.input = session.input.slice(index + 1);
        const output = session.output;
        session.chain = session.chain.then(async () => {
          const out = await runLine(line, state);
          if (out !== undefined) output.push(`${out}\n`);
        });
      }
      reply(socket, call.xid, 0, ints(0, data.length));
      return;
    }
    case DEVICE_READ: {
      call.i32();
      const requestSize = call.u32();
      const ioTimeout = call.u32();
      const deadline = Date.now() + ioTimeout;
      const output = session.output;
      while (!output.length && Date.now() < deadline) {
        if (socket.destroyed) return;
        await sleep(5);
      }
      if (socket.destroyed) return;
      if (!output.length) {
        reply(socket, call.xid, 0, ints(ERR_IO_TIMEOUT, 0, 0));
        return;
      }
      const pending = Buffer.from(output[0], 'latin1');
      const chunk = pending.subarray(0, requestSize);
      if (chunk.length === pending.length) output.shift();
      else output[0] = pending.subarray(chunk.length).toString('latin1');
      const reason = chunk.length === pending.length ? REASON_END : 0;
      reply(socket, call.xid, 0, Buffer.concat([ints(0, reason), opaque(chunk)]));
      return;
    }
    case DEVICE_CLEAR:
      session.input = '';
      session.output = []; // replies still being worked out land in the old array
      reply(socket, call.xid, 0, ints(0));
      return;
    case DEVICE_LOCAL:
      if (state.noLocal) {
        reply(socket, call.xid, 0, ints(8)); // operation not supported
        return;
      }
      state.localCalls++;
      state.remote = false;
      reply(socket, call.xid, 0, ints(0));
      return;
    case DESTROY_LINK:
      reply(socket, call.xid, 0, ints(0));
      return;
    default:
      reply(socket, call.xid, 3);
  }
}

// --- SCPI -------------------------------------------------------------------

/**
 * The manual's rule (3.3.2): max(1 ms, k * span / RBW / VBW), k = 3 or 12.
 * `sweepDelayMs` is a floor, so a test can make sweeps as slow as it likes.
 */
function sweepTimeSeconds(state) {
  const span = Math.max(1, state.stopHz - state.startHz);
  const k = state.sweepSpeed === 'ACCU' ? 12 : 3;
  const ruled = clamp((k * span) / state.rbwHz / state.vbwHz, 0.001, 4000);
  return Math.max(ruled, state.sweepDelayMs / 1000);
}

/**
 * Optional SCPI nodes dropped, so the manual's spelling and the LabVIEW
 * driver's reach the same case: [:SENSe], POWer[:RF], GAIN[:STATe],
 * Y[:SCALe], TRACe[1][:DATA], INITiate[:IMMediate].
 */
function canonical(key) {
  return key
    .replace(/^SENS:/, '')
    .replace(/^POW:RF:/, 'POW:')
    .replace(/^POW:GAIN:STAT$/, 'POW:GAIN')
    .replace(/:Y:SCAL:/, ':Y:')
    .replace(/^TRAC1?(:DATA)?$/, 'TRAC')
    .replace(/^INIT:IMM$/, 'INIT');
}

const sci = (n) => n.toExponential(6).toUpperCase();
const onOff = (arg) => /^(1|ON)$/i.test((arg ?? '').trim());
const flag = (v) => (v ? '1' : '0');

function coupleAttenuation(state) {
  if (state.attenAuto) {
    state.attenDb = clamp(Math.ceil((state.refLevelDbm + 20) / 2) * 2, 0, state.limits.maxAtten);
  }
}

const ladder = (state, all) => all.filter((hz) => hz <= state.limits.maxBwHz);

function coupleBandwidths(state) {
  if (state.rbwAuto) {
    state.rbwHz = snapToLadder((state.stopHz - state.startHz) / 100, ladder(state, RBW_HZ));
  }
  if (state.vbwAuto) state.vbwHz = state.rbwHz;
}

async function execute(raw, state) {
  if (!raw) return undefined;
  state.commandLog.push(raw);
  const space = raw.search(/\s/);
  const head = (space < 0 ? raw : raw.slice(0, space)).toUpperCase().replace(/^:/, '');
  const arg = space < 0 ? '' : raw.slice(space + 1).trim();
  const isQuery = head.endsWith('?');
  const key = canonical(isQuery ? head.slice(0, -1) : head);
  // a unit that has stopped answering altogether, or never answers one header
  if (state.silent) return undefined;
  if (state.ignores.includes(key)) return undefined;
  // a test can name settings this unit will not carry out: flagged, not applied
  if (!isQuery && state.refuses.includes(key)) {
    state.esr |= 0x10;
    return undefined;
  }
  const max = state.maxFrequencyHz;

  switch (key) {
    case '*IDN':
      return isQuery ? state.identity : undefined;
    case '*CLS':
      state.esr = 0;
      return undefined;
    case '*ESR': {
      if (!isQuery) return undefined;
      const esr = state.esr;
      state.esr = 0;
      return String(esr);
    }
    case '*OPC':
      // firmware before 1.8R4 could freeze on this; the driver must not ask
      state.opcQueries += isQuery ? 1 : 0;
      return isQuery ? '1' : undefined;
    case 'INST': {
      if (isQuery) return state.mode;
      // the spectrum mode has one name per family (SA, or GPSA on the SSA5000A)
      const want = arg.toUpperCase();
      if (['SA', 'GPSA'].includes(want) && want !== state.spectrumMode) {
        state.esr |= 0x10;
        return undefined;
      }
      state.mode = want;
      return undefined;
    }
    case 'INST:MEAS': {
      if (isQuery) return state.measurement;
      // each family has its own word for "no measurement running"
      const want = arg.toUpperCase();
      if (['SA', 'OFF'].includes(want) && want !== state.plainMeasurement) {
        state.esr |= 0x10;
        return undefined;
      }
      state.measurement = want;
      return undefined;
    }
    case 'INIT:CONT':
      if (isQuery) return flag(state.continuous);
      state.continuous = onOff(arg);
      return undefined;
    case 'INIT':
      // restarts the sweep; in continuous mode it simply carries on after
      state.restartCount += 1;
      state.sweepStartedAt = Date.now();
      state.freshAt = Date.now() + sweepTimeSeconds(state) * 1000;
      return undefined;
    case 'FREQ:STAR':
      if (isQuery) return String(state.startHz);
      state.startHz = clamp(parseNumber(arg), 0, max);
      if (state.stopHz - state.startHz < 100) state.stopHz = state.startHz + 100;
      coupleBandwidths(state);
      return undefined;
    case 'FREQ:STOP':
      if (isQuery) return String(state.stopHz);
      state.stopHz = clamp(parseNumber(arg), 100, max);
      if (state.stopHz - state.startHz < 100) state.startHz = Math.max(0, state.stopHz - 100);
      coupleBandwidths(state);
      return undefined;
    case 'SWE:POIN':
      if (state.limits.fixedPoints) {
        // not a spectrum-analyzer command on the SVA1000X: no reply at all
        state.esr |= 0x20;
        return undefined;
      }
      if (isQuery) return String(state.pointCountReadback ?? state.points);
      state.points = clamp(Math.round(parseNumber(arg)), 201, 10001);
      return undefined;
    case 'BWID:RES':
      if (isQuery) return sci(state.rbwHz);
      state.rbwHz = snapToLadder(parseNumber(arg), ladder(state, RBW_HZ));
      state.rbwAuto = false;
      coupleBandwidths(state);
      return undefined;
    case 'BWID:RES:AUTO':
      if (isQuery) return flag(state.rbwAuto);
      state.rbwAuto = onOff(arg);
      coupleBandwidths(state);
      return undefined;
    case 'BWID:VID':
      if (isQuery) return sci(state.vbwHz);
      state.vbwHz = snapToLadder(parseNumber(arg), ladder(state, VBW_HZ));
      state.vbwAuto = false;
      return undefined;
    case 'BWID:VID:AUTO':
      if (isQuery) return flag(state.vbwAuto);
      state.vbwAuto = onOff(arg);
      coupleBandwidths(state);
      return undefined;
    case 'DISP:WIND:TRAC:Y:RLEV':
      if (isQuery) return sci(state.refLevelDbm);
      state.refLevelDbm = clamp(parseNumber(arg), state.limits.minRef, state.limits.maxRef);
      coupleAttenuation(state);
      return undefined;
    case 'UNIT:POW':
      if (isQuery) return state.unit;
      state.unit = arg.toUpperCase();
      return undefined;
    case 'TRAC1:TYPE':
    case 'TRAC1:MODE':
      // the SHA manual documents :TYPE, the SVA guide :MODE; each knows one
      if (key !== state.traceTypeHeader) {
        state.esr |= 0x20;
        return undefined;
      }
      if (isQuery) return state.traceType;
      state.traceType = arg.toUpperCase();
      return undefined;
    case 'SWE:TIME:AUTO':
      if (isQuery) return flag(state.sweepTimeAuto);
      state.sweepTimeAuto = onOff(arg);
      return undefined;
    case 'SWE:TIME':
      if (isQuery) return sci(state.sweepTimeAuto || !state.manualSweepS ? sweepTimeSeconds(state) : state.manualSweepS);
      state.manualSweepS = parseNumber(arg);
      return undefined;
    case 'SWE:SPE':
      if (isQuery) return state.sweepSpeed;
      state.sweepSpeed = arg.toUpperCase().startsWith('ACCU') ? 'ACCU' : 'NORM';
      return undefined;
    case 'POW:ATT':
      if (isQuery) return String(state.attenDb);
      state.attenDb = clamp(
        Math.round(parseNumber(arg) / state.limits.attenStep) * state.limits.attenStep,
        0,
        state.limits.maxAtten
      );
      state.attenAuto = false;
      return undefined;
    case 'POW:ATT:AUTO':
      if (isQuery) return flag(state.attenAuto);
      state.attenAuto = onOff(arg);
      coupleAttenuation(state);
      return undefined;
    case 'POW:GAIN':
      if (isQuery) return flag(state.preamp);
      state.preamp = onOff(arg);
      return undefined;
    case 'DET:TRAC1': {
      if (isQuery) return state.detector;
      const want = arg.toUpperCase();
      if (['POS', 'NEG', 'SAMP', 'AVER', 'NORMAL'].includes(want)) state.detector = want;
      return undefined;
    }
    case 'FORM':
      if (isQuery) return state.format;
      state.format = arg.toUpperCase().startsWith('ASC') ? 'ASC' : 'REAL';
      return undefined;
    case 'TRAC': {
      if (!isQuery || state.format !== 'ASC') return undefined;
      state.traceReads += 1;
      // a trace read before the restarted sweep is through mixes old and new
      if (Date.now() < state.freshAt - 5) state.staleReads += 1;
      const n = state.tracePoints ?? state.points;
      const draw = () => Array.from({ length: n }, (_, i) => state.trace(i, n).toExponential(6)).join(',');
      if (!state.realSweepMs) return draw();
      const now = Date.now();
      if (!state.heldTrace || state.heldPoints !== n || now - state.sweepStartedAt >= state.realSweepMs) {
        state.heldTrace = draw();
        state.heldPoints = n;
        state.sweepsCompleted += 1;
      }
      state.sweepStartedAt = now; // the query restarts the sweep
      return state.heldTrace;
    }
    default:
      // an undefined header: a command error in the event register, and no
      // reply.
      state.esr |= 0x20;
      return undefined;
  }
}
