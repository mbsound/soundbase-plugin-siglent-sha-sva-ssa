// Contract tests for the SHA850A adapter, driven through the real shell over
// real HTTP, against the fake instrument in driver/fake-sha850a.js.
//
// These prove the plugin against the manual, not against a real analyzer.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HANDSHAKE_PREFIX } from '@soundbase/plugin-contract';
import { startFakeSHA850A } from '../driver/fake-sha850a.js';
import {
  SHA850A,
  RBW_HZ,
  VBW_HZ,
  parseTrace,
  parseNumber,
  snapToLadder,
  normalizeModel,
  isSupportedModel,
} from '../driver/sha850a.js';
import {
  PRODUCT,
  PRODUCT_SHA851A,
  PRODUCT_SHA861A,
  PRODUCT_SHA862A,
  PRODUCT_SVA1015X,
  PRODUCT_SVA1032X,
  PRODUCT_SVA1075X,
  PRODUCTS,
  discoverDevices,
  createSpectrumAnalyzerAdapter,
} from '../adapter.js';

// tests must not go looking on whatever network this machine is on
process.env.SIGLENT_DISCOVERY = 'off';

const manifest = JSON.parse(
  readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8')
);

const instrument = await startFakeSHA850A();
const HOST = '127.0.0.1';
const DEVICE_ID = `net:${HOST}:${instrument.port}`;
const DEVICE_PATH = `/devices/${encodeURIComponent(DEVICE_ID)}`;
const START_HZ = 470_000_000;
const STOP_HZ = 616_000_000;

const handle = await (await import('../main.js')).default;

const request = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

const deviceRecord = async (id = DEVICE_ID) => {
  const { body } = await request('GET', '/devices');
  return body.devices.find((d) => d.id === id);
};

const addDevice = async () => {
  const added = await request('POST', '/devices', {
    id: DEVICE_ID,
    product: PRODUCT,
    config: { host: HOST, port: instrument.port, connection: 'socket' },
  });
  assert.ok([200, 201].includes(added.status), JSON.stringify(added));
};

const waitForStatus = async (status, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  let device;
  while (Date.now() < deadline) {
    device = await deviceRecord();
    if (device.status.status === status) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  return device;
};

test.after(async () => {
  await handle.close();
  await instrument.close();
});

test('the manifest is valid and the handshake reports a real port', () => {
  assert.equal(handle.manifest.id, manifest.id);
  assert.ok(handle.port > 0);
  assert.equal(HANDSHAKE_PREFIX, 'SB_PLUGIN_READY ');
});

test('every product the adapter announces is declared in the manifest', () => {
  const declared = manifest.products.map((p) => p.deviceTypeId);
  for (const product of [
    PRODUCT,
    PRODUCT_SHA851A,
    PRODUCT_SHA861A,
    PRODUCT_SHA862A,
    PRODUCT_SVA1015X,
    PRODUCT_SVA1032X,
    PRODUCT_SVA1075X,
    ...Object.values(PRODUCTS),
  ]) {
    assert.ok(declared.includes(product), `${product} not in ${declared}`);
    assert.ok(product.startsWith(`plugin:${manifest.id}/`));
  }
});

test('SHA861A and SHA862A are discovered under their own products', async () => {
  const units = await Promise.all([
    startFakeSHA850A({ identity: 'Siglent,SHA861A,861,1.6R10', maxFrequencyHz: 3_600_000_000 }),
    startFakeSHA850A({ identity: 'Siglent,SHA862A,862,1.6R10' }),
  ]);
  try {
    const found = await discoverDevices({ addresses: units.map((u) => `${HOST}:${u.port}`).join(',') });
    assert.deepEqual(found.map((u) => u.product), [PRODUCT_SHA861A, PRODUCT_SHA862A]);
    assert.deepEqual(found.map((u) => u.id), units.map((u) => `net:${HOST}:${u.port}`));
  } finally {
    await Promise.all(units.map((u) => u.close()));
  }
});

for (const [model, product, maximum, connection] of [
  ['SHA861A', PRODUCT_SHA861A, 3_600_000_000, 'socket'],
  ['SHA862A', PRODUCT_SHA862A, 7_500_000_000, 'vxi11'],
]) {
  test(`${model} opens, clamps its range, applies bandwidths, and sweeps over ${connection}`, async () => {
    const fake = await startFakeSHA850A({ transport: connection, identity: `Siglent,${model},123,1.6R10`, maxFrequencyHz: maximum });
    const adapter = createSpectrumAnalyzerAdapter({ product, config: { host: HOST, port: fake.port, connection } });
    try {
      const opened = await adapter.open();
      assert.equal(opened.identity.model, model);
      assert.equal(opened.capabilities.maxFrequencyHz, maximum);
      const applied = await adapter.applyConfig({ startHz: maximum - 1_000_000, stopHz: maximum + 1_000_000, pointCount: 401, rbwHz: 100_000, vbwHz: 30_000 });
      assert.equal(applied.stopHz, maximum);
      assert.equal(applied.rbwHz, 100_000);
      assert.equal(applied.vbwHz, 30_000);
      const tracePromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('No sweep received')), 5_000);
        adapter.onFatal = (err) => { clearTimeout(timer); reject(err); };
        adapter.startSweep((values) => { clearTimeout(timer); resolve(values); }).catch(reject);
      });
      const values = await tracePromise;
      assert.equal(values.length, applied.pointCount);
      assert.ok(values.every(Number.isFinite));
      await adapter.stopSweep();
    } finally {
      await adapter.close();
      await fake.close();
    }
  });
}

test('the log names the setting an analyzer refuses, once, and says when it clears', async () => {
  // as seen on a real SVA1015X (firmware 3.2.2.5.1R1): every apply came back
  // with event status 16 and nothing in the log said which setting caused it
  const fake = await startFakeSHA850A({ family: 'SVA', identity: 'Siglent Technologies,SVA1015X,1,3.2.2.5.1R1', maxFrequencyHz: 1.5e9 });
  fake.state.refuses = ['SWE:SPE'];
  const adapter = createSpectrumAnalyzerAdapter({ product: PRODUCT_SVA1015X, config: { host: HOST, port: fake.port, connection: 'socket' } });
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    await adapter.open();
    const applied = await adapter.applyConfig({ startHz: START_HZ, stopHz: STOP_HZ });
    assert.equal(applied.controls.sweepRule, 'normal', 'the readback is still echoed');
    await adapter.applyConfig({ startHz: START_HZ, stopHz: STOP_HZ });
    await adapter.applyConfig({ startHz: START_HZ, stopHz: STOP_HZ + 1_000_000 });
    const refusals = lines.filter((l) => /the analyzer refused/.test(l));
    assert.equal(refusals.length, 1, 'said once, not on every apply');
    assert.match(refusals[0], /sweep rule \(not applied, event status 16\)/);
    assert.doesNotMatch(refusals[0], /frequency range|RBW|VBW|reference level|detector|preamp|attenuation/);

    fake.state.refuses = [];
    await adapter.applyConfig({ controls: { sweepRule: 'accuracy' } });
    assert.ok(lines.some((l) => /now accepts every setting/.test(l)));
  } finally {
    console.log = original;
    await adapter.close();
    await fake.close();
  }
});

test('a request repeating the settings just applied sends nothing to the analyzer', async () => {
  // SoundBase sent the same configuration five and nine times in a row to a
  // real SVA1015X; each one restarted the sweep
  const fake = await startFakeSHA850A({ family: 'SVA', identity: 'Siglent Technologies,SVA1015X,1,3.2.2.5.1R1', maxFrequencyHz: 1.5e9 });
  const adapter = createSpectrumAnalyzerAdapter({ product: PRODUCT_SVA1015X, config: { host: HOST, port: fake.port, connection: 'socket' } });
  const settle = () => new Promise((r) => setTimeout(r, 60));
  try {
    await adapter.open();
    const cfg = { startHz: START_HZ, stopHz: STOP_HZ, controls: { preamp: 'off', detector: 'POS' } };
    const first = await adapter.applyConfig(cfg);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No sweep received')), 5_000);
      adapter.startSweep(() => { clearTimeout(timer); resolve(); }).catch(reject);
    });
    await settle();
    const restarts = fake.state.restartCount;
    const sent = () => fake.state.commandLog.filter((c) => !/^:TRAC\? 1$/i.test(c)).length;
    const before = sent();

    // the same request, with its fields in another order, four more times
    for (let i = 0; i < 4; i++) {
      const again = await adapter.applyConfig({ controls: { detector: 'POS', preamp: 'off' }, stopHz: STOP_HZ, startHz: START_HZ });
      assert.deepEqual(again, first);
    }
    await settle();
    assert.equal(sent(), before, 'no commands beyond trace reads');
    assert.equal(fake.state.restartCount, restarts, 'the sweep was not restarted');

    // a real change is still applied
    const changed = await adapter.applyConfig({ ...cfg, stopHz: STOP_HZ + 20_000_000 });
    assert.equal(changed.stopHz, STOP_HZ + 20_000_000);
    await settle(); // the restart is an unacknowledged socket write
    assert.equal(fake.state.restartCount, restarts + 1);
    assert.ok(sent() > before);
    await adapter.stopSweep();
  } finally {
    await adapter.close();
    await fake.close();
  }
});

test('two differently worded requests for the same settings stop disturbing the sweep', async () => {
  // a real SVA1015X at a span over 150 MHz: SoundBase kept alternating between
  // two requests that both came back as the same 751-point sweep, and the
  // trace stuttered
  const fake = await startFakeSHA850A({ family: 'SVA', identity: 'Siglent Technologies,SVA1015X,1,3.2.2.5.1R1', maxFrequencyHz: 1.5e9 });
  const adapter = createSpectrumAnalyzerAdapter({ product: PRODUCT_SVA1015X, config: { host: HOST, port: fake.port, connection: 'socket' } });
  const settle = () => new Promise((r) => setTimeout(r, 60));
  const sent = () => fake.state.commandLog.filter((c) => !/^:TRAC\? 1$/i.test(c)).length;
  try {
    await adapter.open();
    const byStep = { startHz: 470e6, stopHz: 636e6, pointCount: 831, stepHz: 200_000 };
    const byCount = { startHz: 470e6, stopHz: 636e6, pointCount: 751 };
    const first = await adapter.applyConfig(byStep);
    assert.equal(first.pointCount, 751);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('No sweep received')), 5_000);
      adapter.startSweep(() => { clearTimeout(timer); resolve(); }).catch(reject);
    });
    await settle();
    const restarts = fake.state.restartCount;

    // the other wording is new, so it is really applied, but it changes
    // nothing and the sweep is left running
    assert.deepEqual(await adapter.applyConfig(byCount), first);
    await settle();
    assert.equal(fake.state.restartCount, restarts, 'no restart when nothing changed');

    // from here on, either wording is answered without sending anything
    const before = sent();
    for (let i = 0; i < 6; i++) {
      assert.deepEqual(await adapter.applyConfig(i % 2 ? byCount : byStep), first);
    }
    await settle();
    assert.equal(sent(), before);
    assert.equal(fake.state.restartCount, restarts);
    await adapter.stopSweep();
  } finally {
    await adapter.close();
    await fake.close();
  }
});

test('only the frequency edge that changes is sent, and a refused edge is named', async () => {
  const fake = await startFakeSHA850A({ family: 'SVA', identity: 'Siglent Technologies,SVA1015X,1,3.2.2.5.1R1', maxFrequencyHz: 1.5e9 });
  const adapter = createSpectrumAnalyzerAdapter({ product: PRODUCT_SVA1015X, config: { host: HOST, port: fake.port, connection: 'socket' } });
  const writes = (re) => fake.state.commandLog.filter((c) => re.test(c) && !c.includes('?')).length;
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    await adapter.open();
    await adapter.applyConfig({ startHz: 470e6, stopHz: 616e6 });
    assert.equal(writes(/FREQ:STAR/i), 1);
    assert.equal(writes(/FREQ:STOP/i), 1);
    // widening the top edge: the start is not sent again
    const wider = await adapter.applyConfig({ startHz: 470e6, stopHz: 636e6 });
    assert.equal(wider.stopHz, 636e6);
    assert.equal(writes(/FREQ:STAR/i), 1);
    assert.equal(writes(/FREQ:STOP/i), 2);
    // the same range in different words (so it is really applied): neither edge is sent
    await adapter.applyConfig({ startHz: 470e6, stopHz: 636e6, pointCount: 400 });
    assert.equal(writes(/FREQ:STAR/i), 1);
    assert.equal(writes(/FREQ:STOP/i), 2);

    fake.state.refuses = ['FREQ:STOP'];
    await adapter.applyConfig({ startHz: 470e6, stopHz: 700e6 });
    const refusal = lines.find((l) => /the analyzer refused/.test(l));
    assert.match(refusal, /stop frequency 700000000 Hz \(not applied, event status 16\)/);
    assert.doesNotMatch(refusal, /start frequency/);
  } finally {
    console.log = original;
    await adapter.close();
    await fake.close();
  }
});

test('the log scores the traces read, so a stutter can be located', async () => {
  const fake = await startFakeSHA850A({ family: 'SVA', identity: 'Siglent Technologies,SVA1015X,1,3.2.2.5.1R1', maxFrequencyHz: 1.5e9 });
  const adapter = createSpectrumAnalyzerAdapter({ product: PRODUCT_SVA1015X, config: { host: HOST, port: fake.port, connection: 'socket' } });
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    await adapter.open();
    await adapter.applyConfig({ startHz: 470e6, stopHz: 622e6 });
    let seen = 0;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Not enough sweeps')), 8_000);
      adapter.startSweep(() => {
        if (++seen >= 14) { clearTimeout(timer); resolve(); } // over a second's worth
      }).catch(reject);
    });
    await adapter.stopSweep();
    const report = lines.find((l) => /traces over/.test(l));
    assert.ok(report, 'stopping writes the score');
    assert.match(report, /at 470\.000-622\.000 MHz/);
    assert.match(report, /\d+ read \(\d+\.\d\/s\)/);
    assert.match(report, /read time avg \d+ ms max \d+ ms/);
    assert.match(report, /reading every 100 ms/);
    assert.match(report, /0 identical to the one before/);
    assert.match(report, /updated ones 100% new on average/);
  } finally {
    console.log = original;
    await adapter.close();
    await fake.close();
  }
});

for (const [span, realSweepMs] of [
  ['146 MHz', 55],
  ['166 MHz', 63],
  ['a slow 400 ms sweep', 400],
]) {
  test(`an analyzer that restarts its sweep when read is given time to finish one (${span})`, async () => {
    // The real SVA1015X on firmware 3.2.2.5.1R1. It reported a 39-41 ms sweep.
    // Read every 58 ms, half the traces at a 146 MHz span were repeats, and at
    // 166 MHz all 174 in ten seconds were: no sweep ever finished, and the
    // trace froze on the analyzer's own screen too.
    const fake = await startFakeSHA850A({ family: 'SVA', identity: 'Siglent Technologies,SVA1015X,1,3.2.2.5.1R1', maxFrequencyHz: 1.5e9, sweepDelayMs: 41 });
    fake.state.realSweepMs = realSweepMs;
    const adapter = createSpectrumAnalyzerAdapter({ product: PRODUCT_SVA1015X, config: { host: HOST, port: fake.port, connection: 'socket' } });
    const lines = [];
    const original = console.log;
    console.log = (line) => lines.push(String(line));
    try {
      await adapter.open();
      await adapter.applyConfig({ startHz: 470e6, stopHz: 636e6 });
      const traces = [];
      await adapter.startSweep((amps) => traces.push(amps.join()));
      // long enough to settle whatever the sweep really takes
      await new Promise((r) => setTimeout(r, realSweepMs > 200 ? 4_500 : 2_000));
      const settledFrom = traces.length;
      const completedFrom = fake.state.sweepsCompleted;
      await new Promise((r) => setTimeout(r, realSweepMs > 200 ? 3_000 : 2_000));
      const settled = traces.slice(settledFrom);
      const repeats = settled.filter((t, i) => i > 0 && t === settled[i - 1]).length;
      assert.ok(settled.length >= 3, `traces keep coming (${settled.length})`);
      assert.ok(repeats <= 1, `the trace is live, not frozen: ${repeats} repeats in ${settled.length}`);
      assert.ok(fake.state.sweepsCompleted - completedFrom >= settled.length - 1, 'the analyzer is finishing its sweeps');
      if (realSweepMs > 200) {
        assert.ok(lines.some((l) => /had not finished a sweep between reads; reading its trace every \d+ ms now/.test(l)), 'the log says the pace changed');
      }
      await adapter.stopSweep();
    } finally {
      console.log = original;
      await adapter.close();
      await fake.close();
    }
  });
}

test('stopping and starting again quickly leaves one reader, not two', async () => {
  // found against a simulated SVA1015X: after stop, apply, start within 100 ms
  // the traces came twice as fast, because the first reading loop never ended
  const fake = await startFakeSHA850A({ family: 'SVA', identity: 'Siglent Technologies,SVA1015X,1,3.2.2.5.1R1', maxFrequencyHz: 1.5e9, sweepDelayMs: 39 });
  const adapter = createSpectrumAnalyzerAdapter({ product: PRODUCT_SVA1015X, config: { host: HOST, port: fake.port, connection: 'socket' } });
  const countFor = async (ms) => {
    const before = fake.state.traceReads;
    await new Promise((r) => setTimeout(r, ms));
    return fake.state.traceReads - before;
  };
  try {
    await adapter.open();
    await adapter.applyConfig({ startHz: 470e6, stopHz: 616e6 });
    await adapter.startSweep(() => {});
    await new Promise((r) => setTimeout(r, 150));
    const once = await countFor(1000);
    // five quick restarts, each inside the reading loop's nap
    for (let i = 0; i < 5; i++) {
      await adapter.stopSweep();
      await adapter.startSweep(() => {});
    }
    await new Promise((r) => setTimeout(r, 150));
    const after = await countFor(1000);
    assert.ok(once >= 6, `reading at a normal rate first (${once}/s)`);
    assert.ok(after <= once * 1.3, `still one reader after restarts: ${once}/s before, ${after}/s after`);
    await adapter.stopSweep();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(await countFor(300), 0, 'stop ends every reader');
  } finally {
    await adapter.close();
    await fake.close();
  }
});

// --- faults -------------------------------------------------------------------

const openSva = async (options = {}) => {
  const fake = await startFakeSHA850A({ family: 'SVA', identity: 'Siglent Technologies,SVA1015X,1,3.2.2.5.1R1', maxFrequencyHz: 1.5e9, sweepDelayMs: 39, ...options });
  const adapter = createSpectrumAnalyzerAdapter({ product: PRODUCT_SVA1015X, config: { host: HOST, port: fake.port, connection: options.transport ?? 'socket' } });
  return { fake, adapter };
};

test('an analyzer that never answers *ESR? is asked once, briefly, and works without it', async () => {
  const { fake, adapter } = await openSva();
  fake.state.ignores = ['*ESR'];
  try {
    await adapter.open();
    const started = Date.now();
    const applied = await adapter.applyConfig({ startHz: 470e6, stopHz: 616e6 });
    assert.equal(applied.stopHz, 616e6);
    assert.ok(Date.now() - started < 3_000, `the first apply waited ${Date.now() - started} ms`);
    const again = Date.now();
    await adapter.applyConfig({ startHz: 470e6, stopHz: 636e6 });
    assert.ok(Date.now() - again < 600, 'later applies do not wait again');
    assert.equal(fake.state.commandLog.filter((c) => /^\*ESR\?$/i.test(c)).length, 1);
  } finally {
    await adapter.close();
    await fake.close();
  }
});

for (const transport of ['socket', 'vxi11']) {
  test(`an analyzer slow to hand over its trace is read one request at a time (${transport})`, async () => {
    const { fake, adapter } = await openSva({ transport });
    fake.state.traceDelayMs = 150; // three times the reading interval
    let delivered = 0;
    try {
      await adapter.open();
      await adapter.applyConfig({ startHz: 470e6, stopHz: 636e6 });
      await adapter.startSweep(() => { delivered += 1; });
      await adapter.stopSweep();
      await adapter.startSweep(() => { delivered += 1; });
      const before = fake.state.traceReads;
      await new Promise((r) => setTimeout(r, 2_000));
      const reads = fake.state.traceReads - before;
      assert.ok(reads >= 6 && reads <= 12, `about five a second, never piled up (${reads} in 2 s)`);
      assert.ok(delivered >= reads - 2, `what is read is delivered (${delivered} of ${reads})`);
      await adapter.stopSweep();
    } finally {
      await adapter.close();
      await fake.close();
    }
  });
}

test('an analyzer that stops answering mid-scan fails the scan with a plain message, once', async () => {
  const { fake, adapter } = await openSva();
  const fatals = [];
  try {
    await adapter.open();
    await adapter.applyConfig({ startHz: 470e6, stopHz: 616e6 });
    adapter.onFatal = (err) => fatals.push(err.message);
    let delivered = 0;
    await adapter.startSweep(() => { delivered += 1; });
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(delivered > 0);
    fake.state.silent = true;
    const deadline = Date.now() + 8_000;
    while (!fatals.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fatals.length, 1, JSON.stringify(fatals));
    assert.match(fatals[0], /stopped answering while scanning/);
    const reads = fake.state.traceReads;
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(fake.state.traceReads, reads, 'nothing keeps asking after the failure');
  } finally {
    fake.state.silent = false;
    await adapter.close();
    await fake.close();
  }
});

test('a trace that is not numbers fails the scan and says so', async () => {
  const { fake, adapter } = await openSva();
  const fatals = [];
  try {
    await adapter.open();
    await adapter.applyConfig({ startHz: 470e6, stopHz: 616e6 });
    adapter.onFatal = (err) => fatals.push(err.message);
    fake.state.trace = () => NaN;
    await adapter.startSweep(() => {});
    const deadline = Date.now() + 3_000;
    while (!fatals.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(fatals.length, 1, JSON.stringify(fatals));
    assert.match(fatals[0], /could not be read as a list of numbers/);
  } finally {
    await adapter.close();
    await fake.close();
  }
});

// --- every model in the driver's table, by platform ---------------------------

test('the manifest declares one product, and every model in the driver table uses it', () => {
  // one product means one "(by address)" entry in SoundBase's device list,
  // not one per model; the model is read from the analyzer on connect
  assert.deepEqual(manifest.products.map((p) => p.deviceTypeId), [PRODUCT]);
  assert.equal(Object.keys(PRODUCTS).length, 18);
  for (const product of Object.values(PRODUCTS)) assert.equal(product, PRODUCT);
});

test('a Plus or -R model is recognised however its identity spells it', () => {
  for (const [reported, name] of [
    ['SSA3032X Plus', 'SSA3032X Plus'],
    ['SSA3032X-Plus', 'SSA3032X Plus'],
    ['SSA3032XP', 'SSA3032X Plus'],
    ['ssa3075x_plus', 'SSA3075X Plus'],
    ['SSA3050X-R', 'SSA3050X-R'],
    ['SSA3050XR', 'SSA3050X-R'],
    ['SSA3032', 'SSA3032X'], // the guide's example identity drops the X
    ['SVA1015', 'SVA1015X'],
  ]) {
    assert.equal(normalizeModel(reported), name);
    assert.ok(isSupportedModel(reported), reported);
  }
  // near misses are not ours
  for (const other of ['SSA3032X-RX', 'SSA3044X', 'SSA5086A', 'SVA1050X', 'SDS1104X-E']) {
    assert.equal(isSupportedModel(other), false, other);
  }
});

// [identity model, shown name, top frequency, widest RBW, fake options]
const BENCH_MODELS = [
  ['SSA3021X', 'SSA3021X', 2.1e9, 1e6],
  ['SSA3032', 'SSA3032X', 3.2e9, 1e6],
  ['SSA3015X Plus', 'SSA3015X Plus', 1.5e9, 1e6],
  ['SSA3021X-Plus', 'SSA3021X Plus', 2.1e9, 1e6],
  ['SSA3032XP', 'SSA3032X Plus', 3.2e9, 1e6],
  ['SSA3075X Plus', 'SSA3075X Plus', 7.5e9, 3e6],
  ['SSA3032X-R', 'SSA3032X-R', 3.2e9, 3e6],
  ['SSA3050XR', 'SSA3050X-R', 5.0e9, 3e6],
  ['SSA3075X-R', 'SSA3075X-R', 7.5e9, 3e6],
];
for (const [reported, name, maximum, maxBw] of BENCH_MODELS) {
  test(`${name} (reporting "${reported}") is found, opens with bench limits, and sweeps 751 points`, async () => {
    const fake = await startFakeSHA850A({
      family: 'SVA',
      identity: `Siglent Technologies,${reported},123,3.2.2.6.3R16`,
      maxFrequencyHz: maximum,
      maxBandwidthHz: maxBw,
    });
    const product = PRODUCTS[name];
    assert.ok(product, name);
    try {
      const found = await discoverDevices({ addresses: `${HOST}:${fake.port}` });
      assert.equal(found[0]?.product, product);
      assert.ok(found[0].name.startsWith(name));
    } finally {
      // discovery's own connection is closed; the adapter below opens another
    }
    const adapter = createSpectrumAnalyzerAdapter({ product, config: { host: HOST, port: fake.port, connection: 'socket' } });
    try {
      const opened = await adapter.open();
      assert.equal(opened.identity.model, name);
      assert.equal(opened.capabilities.maxFrequencyHz, maximum);
      assert.equal(Math.max(...opened.capabilities.rbwHz), maxBw);
      assert.equal(opened.capabilities.maxRefLevelDbm, 30);
      assert.equal(opened.capabilities.autoPointCount, true, 'SoundBase hides the points control');
      assert.equal(fake.state.traceType, 'WRIT');
      assert.equal(fake.state.esr, 0);
      const applied = await adapter.applyConfig({
        startHz: maximum - 1_000_000,
        stopHz: maximum + 1_000_000,
        pointCount: 2001,
        rbwHz: 10_000_000,
      });
      assert.equal(applied.stopHz, maximum);
      assert.equal(applied.pointCount, 751);
      assert.equal(applied.rbwHz, maxBw);
      assert.ok(!fake.state.commandLog.some((c) => /SWE:POIN|TRAC1:TYPE|\*OPC/i.test(c)));
      assert.equal(fake.state.esr, 0);
      const values = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('No sweep received')), 5_000);
        adapter.onFatal = (err) => { clearTimeout(timer); reject(err); };
        adapter.startSweep((v) => { clearTimeout(timer); resolve(v); }).catch(reject);
      });
      assert.equal(values.length, 751);
      await adapter.stopSweep();
    } finally {
      await adapter.close();
      await fake.close();
    }
  });
}

for (const [model, maximum] of [
  ['SSA5083A', 13.6e9],
  ['SSA5085A', 26.5e9],
]) {
  test(`${model} opens in GPSA mode with settable points and sweeps`, async () => {
    const fake = await startFakeSHA850A({
      identity: `Siglent Technologies,${model},123,1.9.0.2.3R10`,
      maxFrequencyHz: 28e9,
      spectrumMode: 'GPSA',
    });
    fake.state.mode = 'MA'; // left in modulation analysis by the last user
    const product = PRODUCTS[model];
    const adapter = createSpectrumAnalyzerAdapter({ product, config: { host: HOST, port: fake.port, connection: 'socket' } });
    try {
      const found = await discoverDevices({ addresses: `${HOST}:${fake.port}` });
      assert.equal(found[0]?.product, product);
      const opened = await adapter.open();
      assert.equal(opened.identity.model, model);
      // its spectrum mode is GPSA; an :INST SA would have been refused
      assert.equal(fake.state.mode, 'GPSA');
      assert.ok(fake.state.commandLog.some((c) => /^:INST GPSA$/i.test(c)));
      assert.equal(fake.state.esr, 0);
      assert.equal(opened.capabilities.maxFrequencyHz, maximum);
      assert.equal(Math.max(...opened.capabilities.rbwHz), 10_000_000);
      assert.equal(opened.capabilities.minRefLevelDbm, -170);
      assert.equal(opened.capabilities.autoPointCount, undefined, 'points are settable here');
      const applied = await adapter.applyConfig({
        startHz: 5_000_000_000,
        stopHz: 40_000_000_000,
        pointCount: 2001,
        controls: { attenuation: '15' },
      });
      assert.equal(applied.stopHz, maximum, 'clamped to the model, not the 28 GHz the firmware allows');
      assert.equal(applied.pointCount, 2001);
      assert.equal(Number(applied.controls.attenuation) % 2, 0, 'even attenuator steps only');
      const values = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('No sweep received')), 5_000);
        adapter.onFatal = (err) => { clearTimeout(timer); reject(err); };
        adapter.startSweep((v) => { clearTimeout(timer); resolve(v); }).catch(reject);
      });
      assert.equal(values.length, 2001);
      await adapter.stopSweep();
      assert.equal(fake.state.opcQueries, 0);
    } finally {
      await adapter.close();
      await fake.close();
    }
  });
}

// --- SVA1000X: same LabVIEW driver, limits from programming guide PG0703P ---

test('the three SVA1000X models are discovered under their own products', async () => {
  const units = await Promise.all([
    // the guide's example identity has no trailing X; real units are expected to
    startFakeSHA850A({ family: 'SVA', identity: 'Siglent,SVA1015,15,3.2.2.4.0R2', maxFrequencyHz: 1_500_000_000 }),
    startFakeSHA850A({ family: 'SVA', identity: 'Siglent Technologies,SVA1032X,32,3.2.2.3.2', maxFrequencyHz: 3_200_000_000 }),
    startFakeSHA850A({ family: 'SVA', identity: 'Siglent Technologies,SVA1075X,75,3.2.2.6.3R16' }),
  ]);
  try {
    const found = await discoverDevices({ addresses: units.map((u) => `${HOST}:${u.port}`).join(',') });
    assert.deepEqual(
      found.map((u) => u.product),
      [PRODUCT_SVA1015X, PRODUCT_SVA1032X, PRODUCT_SVA1075X]
    );
    assert.match(found[0].name, /SVA1015X/);
  } finally {
    await Promise.all(units.map((u) => u.close()));
  }
});

for (const [model, product, maximum, connection] of [
  ['SVA1015X', PRODUCT_SVA1015X, 1_500_000_000, 'socket'],
  ['SVA1032X', PRODUCT_SVA1032X, 3_200_000_000, 'vxi11'],
  ['SVA1075X', PRODUCT_SVA1075X, 7_500_000_000, 'socket'],
]) {
  test(`${model} opens with its own limits, keeps 751 points, and sweeps over ${connection}`, async () => {
    const fake = await startFakeSHA850A({
      family: 'SVA',
      transport: connection,
      identity: `Siglent Technologies,${model},123,3.2.2.4.0R2`,
      maxFrequencyHz: maximum,
    });
    fake.state.measurement = 'ACPR'; // left in a measurement by the last user
    const adapter = createSpectrumAnalyzerAdapter({ product, config: { host: HOST, port: fake.port, connection } });
    try {
      const opened = await adapter.open();
      assert.equal(opened.identity.model, model);
      const caps = opened.capabilities;
      assert.equal(caps.maxFrequencyHz, maximum);
      assert.equal(Math.max(...caps.rbwHz), 1_000_000);
      assert.equal(Math.max(...caps.vbwHz), 1_000_000);
      assert.equal(caps.minRefLevelDbm, -100);
      assert.equal(caps.maxRefLevelDbm, 30);
      const choices = (id) => caps.controls.find((c) => c.id === id).choices.map((c) => c.id);
      assert.ok(choices('attenuation').includes('15'), '1 dB attenuator steps');
      assert.ok(!choices('vbwHz').includes('3000000'));
      // opening: plain spectrum is OFF here, and only :TRAC1:MODE is sent
      assert.equal(fake.state.measurement, 'OFF');
      assert.equal(fake.state.traceType, 'WRIT');
      assert.ok(!fake.state.commandLog.some((c) => /TRAC1:TYPE/i.test(c)));
      assert.equal(fake.state.esr, 0);

      const applied = await adapter.applyConfig({
        startHz: maximum - 1_000_000,
        stopHz: maximum + 1_000_000,
        pointCount: 2001,
        rbwHz: 10_000_000,
        vbwHz: 30_000,
        refLevelDbm: 45,
        controls: { attenuation: '77' },
      });
      assert.equal(applied.stopHz, maximum);
      assert.equal(applied.pointCount, 751, 'sweep points are fixed on the SVA1000X');
      assert.equal(applied.rbwHz, 1_000_000);
      assert.equal(applied.vbwHz, 30_000);
      assert.equal(applied.refLevelDbm, 30);
      assert.equal(applied.controls.attenuation, '51');
      // the point count is never asked for or set: the SVA has no such command
      assert.ok(!fake.state.commandLog.some((c) => /SWE:POIN/i.test(c)));
      assert.equal(fake.state.esr, 0);

      const odd = await adapter.applyConfig({ controls: { attenuation: '15' } });
      assert.equal(odd.controls.attenuation, '15');

      const values = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('No sweep received')), 5_000);
        adapter.onFatal = (err) => { clearTimeout(timer); reject(err); };
        adapter.startSweep((v) => { clearTimeout(timer); resolve(v); }).catch(reject);
      });
      assert.equal(values.length, 751);
      await adapter.stopSweep();
      // a socket write is not acknowledged, so give the fake a moment to take it
      for (let i = 0; i < 20 && fake.state.continuous; i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(fake.state.continuous, false);
      assert.equal(fake.state.opcQueries, 0);
    } finally {
      await adapter.close();
      await fake.close();
    }
  });
}

test('SoundBase can add and sweep an SVA1032X using its declared product', async () => {
  const fake = await startFakeSHA850A({
    family: 'SVA',
    identity: 'Siglent Technologies,SVA1032X,32,3.2.2.3.2',
    maxFrequencyHz: 3_200_000_000,
  });
  const id = `net:${HOST}:${fake.port}`;
  const path = `/devices/${encodeURIComponent(id)}`;
  try {
    const added = await request('POST', '/devices', { id, product: PRODUCT_SVA1032X, config: { host: HOST, port: fake.port, connection: 'socket' } });
    assert.ok([200, 201].includes(added.status), JSON.stringify(added.body));
    const configured = await request('POST', `${path}/configuration`, { startHz: START_HZ, stopHz: STOP_HZ, pointCount: 1001 });
    assert.equal(configured.status, 200, JSON.stringify(configured.body));
    assert.equal(configured.body.pointCount, 751);
    assert.equal((await deviceRecord(id)).capabilities.maxFrequencyHz, 3_200_000_000);
    assert.equal((await request('POST', `${path}/sweep/start`)).status, 200);
    const trace = await request('GET', `${path}/trace`);
    assert.equal(trace.status, 200, JSON.stringify(trace.body));
    assert.equal(trace.body.amplitudesDbm.length, 751);
    assert.equal((await request('POST', `${path}/sweep/stop`)).status, 200);
  } finally {
    await request('DELETE', path);
    await fake.close();
  }
});

test('the one product opens an SVA1032X and reports that model and its limits', async () => {
  const fake = await startFakeSHA850A({ family: 'SVA', identity: 'Siglent,SVA1032X,1,3.2', maxFrequencyHz: 3_200_000_000 });
  const adapter = createSpectrumAnalyzerAdapter({ product: PRODUCT, config: { host: HOST, port: fake.port, connection: 'socket' } });
  try {
    const opened = await adapter.open();
    assert.equal(opened.identity.model, 'SVA1032X');
    assert.equal(opened.capabilities.maxFrequencyHz, 3_200_000_000);
    assert.equal(opened.capabilities.autoPointCount, true);
  } finally {
    await adapter.close();
    await fake.close();
  }
});

test('SoundBase can add and sweep an SHA861A using its declared product', async () => {
  const fake = await startFakeSHA850A({ identity: 'Siglent,SHA861A,861,1.6R10', maxFrequencyHz: 3_600_000_000 });
  const id = `net:${HOST}:${fake.port}`;
  const path = `/devices/${encodeURIComponent(id)}`;
  try {
    const added = await request('POST', '/devices', { id, product: PRODUCT_SHA861A, config: { host: HOST, port: fake.port, connection: 'socket' } });
    assert.ok([200, 201].includes(added.status), JSON.stringify(added.body));
    const configured = await request('POST', `${path}/configuration`, { startHz: START_HZ, stopHz: STOP_HZ, pointCount: 401, vbwHz: 30_000 });
    assert.equal(configured.status, 200, JSON.stringify(configured.body));
    assert.equal(configured.body.vbwHz, 30_000);
    assert.equal((await deviceRecord(id)).capabilities.maxFrequencyHz, 3_600_000_000);
    assert.equal((await request('POST', `${path}/sweep/start`)).status, 200);
    const trace = await request('GET', `${path}/trace`);
    assert.equal(trace.status, 200, JSON.stringify(trace.body));
    assert.equal(trace.body.amplitudesDbm.length, 401);
    assert.equal((await request('POST', `${path}/sweep/stop`)).status, 200);
  } finally {
    await request('DELETE', path);
    await fake.close();
  }
});

test('the driver snaps RBW and VBW to the 1-3-10 ladder on a log scale', () => {
  assert.equal(snapToLadder(12_345), 10_000);
  assert.equal(snapToLadder(60_000), 100_000);
  assert.equal(snapToLadder(0.1, RBW_HZ), 1);
  assert.equal(snapToLadder(1e9, VBW_HZ), 10_000_000);
});

test('the driver reads numbers however the instrument writes them', () => {
  assert.equal(parseNumber('616000000'), 616_000_000);
  assert.equal(parseNumber('1.000000E+06'), 1_000_000);
  assert.equal(parseNumber('1 MHz'), 1_000_000);
  assert.equal(parseNumber('5 ms'), 0.005);
  assert.equal(parseNumber('-20.00'), -20);
  assert.ok(Number.isNaN(parseNumber('ON')));
});

test('the driver reads an ASCII trace with a trailing comma or a block header', () => {
  assert.deepEqual(parseTrace('-7.5e+01,-80.25, -90\n'), [-75, -80.25, -90]);
  assert.deepEqual(parseTrace('-75,-80,'), [-75, -80]);
  assert.deepEqual(parseTrace('#17-75,-80'), [-75, -80]);
  assert.throws(() => parseTrace(''), /could not be read/);
  assert.throws(() => parseTrace('-75,oops'), /could not be read/);
});

test('discovery probes the configured addresses and names a stable device', async () => {
  const devices = await discoverDevices({ addresses: `${HOST}:${instrument.port}` });
  assert.equal(devices.length, 1);
  assert.equal(devices[0].id, DEVICE_ID);
  assert.equal(devices[0].product, PRODUCT);
  assert.match(devices[0].name, /SHA852A/);
  assert.equal(devices[0].transport.kind, 'socket');
  assert.deepEqual(await discoverDevices({ addresses: '127.0.0.1:1' }), []);
  assert.deepEqual(await discoverDevices({}), []);
});

test('an SHA851A is offered as its own product, and other makes are not offered', async () => {
  const smaller = await startFakeSHA850A({
    identity: 'Siglent Technologies,SHA851A,SHA8B0000000000,1.2.3.4',
  });
  const other = await startFakeSHA850A({ identity: 'Rigol Technologies,DSA815,1,1.0' });
  try {
    const found = await discoverDevices({ addresses: `${HOST}:${smaller.port}` });
    assert.equal(found[0]?.product, PRODUCT_SHA851A);
    assert.deepEqual(await discoverDevices({ addresses: `${HOST}:${other.port}` }), []);
  } finally {
    await smaller.close();
    await other.close();
  }
});

test('discovery does not classify unknown SHA85 models as an SHA852A', async () => {
  const other = await startFakeSHA850A({ identity: 'Siglent,SHA853A,123,1.8R10' });
  try {
    assert.deepEqual(await discoverDevices({ addresses: `${HOST}:${other.port}` }), []);
  } finally {
    await other.close();
  }
});

test('an invalid point-count readback does not produce invented trace geometry', async () => {
  const fake = await startFakeSHA850A();
  const adapter = createSpectrumAnalyzerAdapter({ config: { host: HOST, port: fake.port, connection: 'socket' } });
  try {
    await adapter.open();
    fake.state.pointCountReadback = 1;
    await assert.rejects(adapter.applyConfig({ startHz: START_HZ, stopHz: STOP_HZ }), /invalid sweep point count: 1/);
  } finally {
    await adapter.close();
    await fake.close();
  }
});

test('the one product opens an SHA851A and reports that model and its limits', async () => {
  const fake = await startFakeSHA850A({ identity: 'Siglent,SHA851A,123,1.8R10', maxFrequencyHz: 3_600_000_000 });
  const adapter = createSpectrumAnalyzerAdapter({ product: PRODUCT, config: { host: HOST, port: fake.port, connection: 'socket' } });
  try {
    const opened = await adapter.open();
    assert.equal(opened.identity.model, 'SHA851A');
    assert.equal(opened.capabilities.maxFrequencyHz, 3_600_000_000);
  } finally {
    await adapter.close();
    await fake.close();
  }
});

test('a product this plugin does not declare is refused, whatever answers', async () => {
  const fake = await startFakeSHA850A({ identity: 'Siglent,SHA861A,123,1.6R10', maxFrequencyHz: 3_600_000_000 });
  const adapter = createSpectrumAnalyzerAdapter({ product: 'plugin:siglent-sha-sva-ssa/sha862a', config: { host: HOST, port: fake.port, connection: 'socket' } });
  try {
    await assert.rejects(adapter.open(), /SHA861A.*selected product/);
  } finally {
    await adapter.close();
    await fake.close();
  }
});

test('the same instrument is reached over VXI-11, and automatic tries it first', async () => {
  const vxi = await startFakeSHA850A({ transport: 'vxi11' });
  try {
    const direct = new SHA850A({ host: HOST, port: vxi.port, connection: 'vxi11' });
    await direct.connect();
    assert.equal(direct.transport, 'vxi11');
    assert.equal(direct.identity.model, 'SHA852A');
    await direct.prepare();
    await direct.setContinuous(false);
    assert.equal(vxi.state.continuous, false);
    await direct.setContinuous(true);
    assert.equal(vxi.state.continuous, true);
    const range = await direct.setFrequencyRange(START_HZ, STOP_HZ);
    assert.deepEqual(range, { startHz: START_HZ, stopHz: STOP_HZ });
    assert.equal(await direct.setPointCount(401), 401);
    assert.equal((await direct.readTrace()).length, 401);
    await direct.close();

    const auto = new SHA850A({
      host: HOST,
      port: vxi.port,
      connection: 'auto',
      connectTimeoutMs: 500,
      ioTimeoutMs: 500,
    });
    await auto.connect();
    assert.equal(auto.transport, 'vxi11');
    await auto.close();

    // a socket-only instrument never answers the RPC, so auto moves on
    const fallback = new SHA850A({
      host: HOST,
      port: instrument.port,
      connection: 'auto',
      connectTimeoutMs: 300,
      ioTimeoutMs: 300,
    });
    await fallback.connect();
    assert.equal(fallback.transport, 'socket');
    await fallback.close();
  } finally {
    await vxi.close();
  }
});

test('opening prepares the instrument and reports capabilities from it', async () => {
  instrument.state.mode = 'VNA'; // left in another mode by the last user
  await addDevice();
  const configured = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: START_HZ,
    stopHz: STOP_HZ,
    pointCount: 1001,
    rbwHz: 100_000,
  });
  assert.equal(configured.status, 200, JSON.stringify(configured.body));

  const device = await deviceRecord();
  assert.equal(device.status.status, 'ok');
  const caps = device.capabilities;
  assert.equal(caps.minFrequencyHz, 9_000);
  assert.equal(caps.maxFrequencyHz, 7_500_000_000);
  assert.deepEqual(caps.rbwHz, RBW_HZ);
  assert.deepEqual(caps.vbwHz, VBW_HZ);
  assert.equal(caps.minRefLevelDbm, -170);
  assert.equal(caps.maxRefLevelDbm, 23);
  assert.notEqual(caps.autoPointCount, true);
  assert.deepEqual(
    caps.controls.map((c) => c.id),
    ['detector', 'attenuation', 'preamp', 'sweepRule', 'vbwHz', 'refLevelDbm']
  );
  // spectrum analyzer mode, single sweep, ASCII dBm traces in clear-write
  assert.equal(instrument.state.mode, 'SA');
  // opening does not start or stop anything: that is start and stop's job
  // asked about (to put it back later), never set
  assert.ok(!instrument.state.commandLog.some((c) => /INIT:CONT(?!\?)/i.test(c)));
  // :TRAC1:MODE (LabVIEW driver) is unknown to this fake, :TRAC1:TYPE (manual)
  // is not; either way clear-write is set and no error is left behind
  assert.equal(instrument.state.traceType, 'WRIT');
  assert.equal(instrument.state.esr, 0);
  assert.equal(instrument.state.mode, 'SA');
  assert.equal(instrument.state.format, 'ASC');
  assert.equal(instrument.state.unit, 'DBM');
  assert.equal(instrument.state.traceType, 'WRIT');
  assert.equal(instrument.state.sweepTimeAuto, true);
  // the preamp is on by default and the reference level is -20 dBm
  assert.equal(instrument.state.preamp, true);
  assert.equal(configured.body.controls.preamp, 'on');
  assert.equal(configured.body.resolved.refLevelDbm, -20);
});

test('the echo reports the point count and sweep time the instrument settled on', async () => {
  const { body } = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: START_HZ,
    stopHz: STOP_HZ,
    pointCount: 1001,
    rbwHz: 100_000,
  });
  assert.equal(body.startHz, START_HZ);
  assert.equal(body.stopHz, STOP_HZ);
  assert.equal(body.pointCount, 1001);
  assert.equal(instrument.state.points, 1001);
  assert.equal(body.rbwHz, 100_000);
  assert.ok(body.resolved.sweepTimeMs > 0);
  assert.equal(body.vbwHz, undefined);
  assert.equal(typeof body.resolved.vbwHz, 'number');
});

test('out-of-range configuration is clamped, not rejected', async () => {
  const { status, body } = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 0,
    stopHz: 9_000_000_000,
    pointCount: 99_999,
    rbwHz: 12_345,
    vbwHz: 50_000_000,
    refLevelDbm: 99,
  });
  assert.equal(status, 200);
  assert.equal(body.startHz, 9_000);
  assert.equal(body.stopHz, 7_500_000_000);
  assert.equal(body.pointCount, 10_001);
  assert.equal(body.rbwHz, 10_000);
  assert.equal(body.vbwHz, 10_000_000);
  assert.equal(body.refLevelDbm, 23);
  assert.equal(body.resolved.vbwHz, 10_000_000);
  assert.equal(body.resolved.refLevelDbm, 23);

  const small = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: START_HZ,
    stopHz: STOP_HZ,
    pointCount: 5,
    refLevelDbm: -20,
  });
  assert.equal(small.body.pointCount, 201);
});

test('VBW can return to auto and step sizes can request more than 2000 points', async () => {
  const manual = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: 470_000_000,
    stopHz: 475_000_000,
    stepHz: 1_000,
    vbwHz: 100_000,
  });
  assert.equal(manual.status, 200, JSON.stringify(manual.body));
  assert.equal(manual.body.pointCount, 5001);
  assert.equal(instrument.state.points, 5001);
  assert.equal(manual.body.vbwHz, 100_000);
  assert.equal(instrument.state.vbwAuto, false);

  const automatic = await request('POST', `${DEVICE_PATH}/configuration`, { vbwHz: null });
  assert.equal(automatic.status, 200, JSON.stringify(automatic.body));
  assert.equal(automatic.body.vbwHz, undefined);
  assert.equal(instrument.state.vbwAuto, true);
  assert.equal(automatic.body.resolved.vbwHz, instrument.state.vbwHz);
});

test('omitting RBW means auto, reported under resolved', async () => {
  const { body } = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: START_HZ,
    stopHz: STOP_HZ,
    rbwHz: null,
  });
  assert.equal(body.rbwHz, undefined);
  assert.ok(RBW_HZ.includes(body.resolved.rbwHz));
  assert.equal(instrument.state.rbwAuto, true);
});

test('controls are merged by id and echoed as the instrument settled on them', async () => {
  const first = await request('POST', `${DEVICE_PATH}/configuration`, {
    controls: { detector: 'NORM', sweepRule: 'accuracy' },
  });
  assert.equal(first.body.controls.detector, 'NORM');
  assert.equal(instrument.state.detector, 'NORMAL');
  assert.equal(first.body.controls.sweepRule, 'accuracy');
  assert.equal(first.body.controls.attenuation, 'auto');

  const second = await request('POST', `${DEVICE_PATH}/configuration`, {
    controls: { attenuation: '20', preamp: 'off' },
  });
  assert.equal(second.body.controls.attenuation, '20');
  assert.equal(second.body.controls.preamp, 'off');
  assert.equal(second.body.controls.detector, 'NORM', 'untouched control survived');
  assert.equal(instrument.state.attenDb, 20);
  assert.equal(instrument.state.preamp, false);

  // an unsupported detector falls back to positive peak; 77 dB clamps to 50
  const third = await request('POST', `${DEVICE_PATH}/configuration`, {
    controls: { detector: 'QPE', attenuation: '77', preamp: 'on', sweepRule: 'normal' },
  });
  assert.equal(third.body.controls.detector, 'POS');
  assert.equal(third.body.controls.attenuation, '50');
  assert.equal(third.body.controls.preamp, 'on');
  assert.equal(third.body.controls.sweepRule, 'normal');
});

test('VBW and reference-level controls apply, clamp, and remain consistent with standard settings', async () => {
  const selected = await request('POST', `${DEVICE_PATH}/configuration`, {
    controls: { vbwHz: '30000', refLevelDbm: -35 },
  });
  assert.equal(selected.status, 200, JSON.stringify(selected.body));
  assert.equal(selected.body.controls.vbwHz, '30000');
  assert.equal(selected.body.controls.refLevelDbm, -35);
  assert.equal(instrument.state.vbwHz, 30_000);
  assert.equal(instrument.state.vbwAuto, false);
  assert.equal(instrument.state.refLevelDbm, -35);

  const standard = await request('POST', `${DEVICE_PATH}/configuration`, { vbwHz: 100_000, refLevelDbm: 99 });
  assert.equal(standard.body.controls.vbwHz, '100000');
  assert.equal(standard.body.controls.refLevelDbm, 23);
  assert.equal(instrument.state.vbwHz, 100_000);
  assert.equal(instrument.state.refLevelDbm, 23);

  const automatic = await request('POST', `${DEVICE_PATH}/configuration`, { controls: { vbwHz: 'auto' } });
  assert.equal(automatic.body.controls.vbwHz, 'auto');
  assert.equal(instrument.state.vbwAuto, true);
  assert.equal(instrument.state.refLevelDbm, 23);
});

test('sweeping produces traces whose geometry matches the effective config', async (t) => {
  const applied = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: START_HZ,
    stopHz: STOP_HZ,
    pointCount: 801,
    rbwHz: 100_000,
    controls: { attenuation: 'auto' },
  });
  const readsBefore = instrument.state.traceReads;
  const started = await request('POST', `${DEVICE_PATH}/sweep/start`);
  assert.equal(started.status, 200);
  t.after(() => request('POST', `${DEVICE_PATH}/sweep/stop`));

  const trace = await request('GET', `${DEVICE_PATH}/trace`);
  assert.equal(trace.status, 200, JSON.stringify(trace.body));
  assert.equal(trace.body.pointCount, 801);
  assert.equal(trace.body.amplitudesDbm.length, 801);
  assert.equal(trace.body.startHz, applied.body.startHz);
  assert.equal(trace.body.stopHz, applied.body.stopHz);
  assert.ok(instrument.state.traceReads > readsBefore);
  assert.equal(instrument.state.continuous, true);

  const amps = trace.body.amplitudesDbm;
  assert.ok(amps[400] > -50, 'carrier in the middle bin');
  assert.ok(amps[10] < -90 && amps[10] > -110, `floor read ${amps[10]}`);

  const next = await request('GET', `${DEVICE_PATH}/trace`);
  assert.ok(next.body.sweepId > trace.body.sweepId);

  // stop means stop: the analyzer itself stops sweeping, and is not read again
  const stopped = await request('POST', `${DEVICE_PATH}/sweep/stop`);
  assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
  assert.equal(instrument.state.continuous, false);
  const readsAtStop = instrument.state.traceReads;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(instrument.state.traceReads, readsAtStop);
});

test('a shorter FFT trace updates the configuration and keeps its original samples', async (t) => {
  instrument.state.tracePoints = 401;
  t.after(() => {
    instrument.state.tracePoints = null;
  });
  await request('POST', `${DEVICE_PATH}/configuration`, { pointCount: 801 });
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  t.after(() => request('POST', `${DEVICE_PATH}/sweep/stop`));
  // Skip any sweep that was already in flight with the old geometry.
  let trace;
  for (let i = 0; i < 3; i++) {
    trace = await request('GET', `${DEVICE_PATH}/trace`);
    if (trace.body.pointCount === 401) break;
  }
  assert.equal(trace.status, 200, JSON.stringify(trace.body));
  assert.equal(trace.body.pointCount, 401);
  assert.equal(trace.body.amplitudesDbm.length, 401);
  assert.ok(trace.body.amplitudesDbm[200] > -50, 'the carrier is still mid-span');
  const config = await request('GET', `${DEVICE_PATH}/configuration`);
  assert.equal(config.body.pointCount, 401);
  instrument.state.tracePoints = null;
  for (let i = 0; i < 4 && trace.body.pointCount !== 801; i++) {
    trace = await request('GET', `${DEVICE_PATH}/trace`);
  }
  assert.equal(trace.body.pointCount, 801);
  assert.equal((await request('GET', `${DEVICE_PATH}/configuration`)).body.pointCount, 801);
});

test('after a settings change the sweep is restarted and no stale trace is read', async (t) => {
  await request('POST', `${DEVICE_PATH}/sweep/stop`);
  instrument.state.sweepDelayMs = 300; // one sweep now takes 300 ms
  t.after(() => {
    instrument.state.sweepDelayMs = 20;
  });
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  t.after(() => request('POST', `${DEVICE_PATH}/sweep/stop`));
  instrument.state.staleReads = 0;
  const restartsBefore = instrument.state.restartCount;
  const applied = await request('POST', `${DEVICE_PATH}/configuration`, { pointCount: 601 });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.ok(applied.body.resolved.sweepTimeMs >= 300);
  const appliedAt = Date.now();
  let trace;
  do {
    trace = await request('GET', `${DEVICE_PATH}/trace`);
  } while (trace.body.amplitudesDbm?.length !== 601 && Date.now() - appliedAt < 5_000);
  assert.equal(trace.body.amplitudesDbm.length, 601);
  assert.equal(instrument.state.restartCount, restartsBefore + 1);
  assert.equal(instrument.state.staleReads, 0);
  assert.equal(instrument.state.continuous, true);
});

test('a command the analyzer rejects is seen through the event register', async () => {
  const direct = new SHA850A({ host: HOST, port: instrument.port, connection: 'socket' });
  try {
    await direct.connect();
    assert.equal(await direct.readEventStatus(), 0);
    instrument.state.esr = 0x20;
    assert.equal(await direct.readEventStatus(), 0x20);
    assert.equal(await direct.readEventStatus(), 0, 'reading clears it');
  } finally {
    await direct.close();
  }
});

test('a dead transport fails the device and the next operation reopens it', async (t) => {
  instrument.state.sweepDelayMs = 20;
  const reopened = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: START_HZ,
    stopHz: STOP_HZ,
    rbwHz: 100_000,
  });
  assert.equal(reopened.status, 200, JSON.stringify(reopened.body));
  assert.equal((await deviceRecord()).status.status, 'ok');

  await request('POST', `${DEVICE_PATH}/sweep/start`);
  t.after(() => request('POST', `${DEVICE_PATH}/sweep/stop`));
  await request('GET', `${DEVICE_PATH}/trace`);
  instrument.dropConnections();

  const device = await waitForStatus('failed', 5_000);
  assert.equal(device.status.status, 'failed', JSON.stringify(device.status));
  assert.match(device.status.message ?? '', /connection|answering/i);
});

test('removing the device hands the analyzer back sweeping', async () => {
  const again = await request('POST', `${DEVICE_PATH}/configuration`, {
    startHz: START_HZ,
    stopHz: STOP_HZ,
  });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.controls.refLevelDbm, 23);
  assert.equal(instrument.state.refLevelDbm, 23);
  await request('POST', `${DEVICE_PATH}/sweep/start`);
  await request('GET', `${DEVICE_PATH}/trace`);
  await request('POST', `${DEVICE_PATH}/sweep/stop`);
  assert.equal(instrument.state.continuous, false);
  const removed = await request('DELETE', DEVICE_PATH);
  assert.ok([200, 204].includes(removed.status), JSON.stringify(removed));
  const deadline = Date.now() + 2_000;
  while (!instrument.state.continuous && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(instrument.state.continuous, true);
  // *OPC? froze remote control on firmware before 1.8R4; it is never sent
  assert.equal(instrument.state.opcQueries, 0);
});
