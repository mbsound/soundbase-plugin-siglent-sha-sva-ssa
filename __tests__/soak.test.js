// A session the way SoundBase Desktop drives one, over real HTTP through the
// real shell, against a fake analyzer that answers as slowly as a real one:
// bursts of repeated configuration, the same settings in two wordings, bounds
// changes, quick stop/start pairs, control changes, and a 40 ms trace poll
// throughout. What is checked is what a user would notice: one steady stream
// of whole, correctly labelled traces, and an analyzer that is not hammered.
//
// SOAK_MS sets how long each run lasts (default 6 s; 60000 for a real soak).

import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeSHA850A } from '../driver/fake-sha850a.js';
import { PRODUCTS } from '../adapter.js';

// tests must not go looking on whatever network this machine is on
process.env.SIGLENT_DISCOVERY = 'off';

const SOAK_MS = Number(process.env.SOAK_MS) || 6_000;
const HOST = '127.0.0.1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const handle = await (await import('../main.js')).default;
test.after(() => handle.close());

const call = async (method, path, body) => {
  const res = await fetch(`${handle.url}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

// a small deterministic generator, so a failing run can be repeated
const rng = (seed) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};

const RUNS = [
  { name: 'SVA1015X over VXI-11', model: 'SVA1015X', family: 'SVA', transport: 'vxi11', max: 1.5e9, seed: 11 },
  { name: 'SVA1015X over the SCPI socket', model: 'SVA1015X', family: 'SVA', transport: 'socket', max: 1.5e9, seed: 23 },
  { name: 'SHA852A over VXI-11', model: 'SHA852A', family: 'SHA', transport: 'vxi11', max: 7.5e9, seed: 37 },
  { name: 'SSA5085A over the SCPI socket', model: 'SSA5085A', family: 'SHA', transport: 'socket', max: 26.5e9, seed: 41, spectrumMode: 'GPSA' },
];

for (const run of RUNS) {
  test(`a SoundBase-style session stays steady: ${run.name}`, { timeout: SOAK_MS + 30_000 }, async () => {
    const fake = await startFakeSHA850A({
      family: run.family,
      transport: run.transport,
      identity: `Siglent Technologies,${run.model},SOAK,1.0`,
      maxFrequencyHz: run.max,
      sweepDelayMs: 39,
      ...(run.spectrumMode ? { spectrumMode: run.spectrumMode } : {}),
    });
    fake.state.queryDelayMs = 3;
    fake.state.traceDelayMs = 30;
    // every trace differs, so a repeated one would show
    let serial = 0;
    let drawn = 0;
    fake.state.trace = (i) => {
      if (i === 0) drawn += 1;
      return -100 + ((serial + drawn + i) % 7);
    };
    const realTrace = fake.state.trace;
    const countReads = () => fake.state.traceReads;

    const random = rng(run.seed);
    const id = `net:${HOST}:${fake.port}`;
    const path = `/devices/${encodeURIComponent(id)}`;
    const failures = [];
    const note = (what) => failures.push(what);
    let effective = null;
    const accepted = new Map(); // "start-stop-points" -> true, every geometry ever echoed
    const remember = (cfg) => {
      if (!cfg) return;
      effective = cfg;
      accepted.set(`${cfg.startHz}-${cfg.stopHz}-${cfg.pointCount}`, true);
    };
    const configure = async (cfg) => {
      const res = await call('POST', `${path}/configuration`, cfg);
      if (res.status !== 200) note(`configuration ${JSON.stringify(cfg)} -> ${res.status} ${JSON.stringify(res.body)}`);
      else remember(res.body);
      return res.body;
    };

    try {
      const added = await call('POST', '/devices', {
        id,
        product: PRODUCTS[run.model],
        config: { host: HOST, port: fake.port, connection: run.transport },
      });
      assert.ok([200, 201].includes(added.status), JSON.stringify(added.body));

      // what SoundBase does on add: the same configuration several times at once
      const base = { startHz: 470e6, stopHz: 616e6 };
      await Promise.all([configure(base), configure(base), configure(base)]);
      const controls = { attenuation: 'auto', detector: 'POS', preamp: 'on', refLevelDbm: -20, sweepRule: 'normal', vbwHz: 'auto' };
      await configure({ ...base, refLevelDbm: -20, controls });
      assert.equal((await call('POST', `${path}/sweep/start`)).status, 200);

      // -- the poller: SoundBase's own loop, 40 ms minimum frame
      let polling = true;
      let lastSweepId = 0;
      const arrivals = [];
      const poller = (async () => {
        while (polling) {
          const started = Date.now();
          const res = await call('GET', `${path}/trace?sinceSweepId=${lastSweepId}`);
          if (res.status === 200 && res.body && res.body.sweepId !== lastSweepId) {
            const t = res.body;
            if (t.sweepId < lastSweepId) note(`sweep id went backwards: ${lastSweepId} -> ${t.sweepId}`);
            lastSweepId = t.sweepId;
            arrivals.push(Date.now());
            if (t.amplitudesDbm.length !== t.pointCount) {
              note(`trace of ${t.amplitudesDbm.length} points labelled as ${t.pointCount}`);
            }
            if (!accepted.has(`${t.startHz}-${t.stopHz}-${t.pointCount}`)) {
              note(`trace labelled ${t.startHz}-${t.stopHz}/${t.pointCount}, which was never echoed`);
            }
            if (!t.amplitudesDbm.every((v) => typeof v === 'number' && Number.isFinite(v))) {
              note('trace with a non-number in it');
            }
          } else if (res.status !== 200 && res.status !== 204 && res.status !== 404) {
            note(`trace read -> ${res.status} ${JSON.stringify(res.body)}`);
          }
          const elapsed = Date.now() - started;
          if (elapsed < 40) await sleep(40 - elapsed);
        }
      })();

      // -- the operator and SoundBase, acting at random
      const actions = { bounds: 0, repeat: 0, restart: 0, control: 0, dialog: 0 };
      let stop = 616e6;
      let preamp = 'on';
      const until = Date.now() + SOAK_MS;
      while (Date.now() < until) {
        await sleep(150 + random() * 450);
        serial += 1;
        const pick = random();
        if (pick < 0.3) {
          actions.bounds += 1;
          stop = 600e6 + Math.round(random() * 60) * 1e6; // either side of a 150 MHz span
          await configure({ startHz: 470e6, stopHz: stop });
        } else if (pick < 0.55) {
          actions.repeat += 1;
          const same = { startHz: 470e6, stopHz: stop };
          await Promise.all([
            configure(same),
            configure(same),
            configure({ ...same, refLevelDbm: -20, controls: { ...controls, preamp } }),
            configure(same),
          ]);
        } else if (pick < 0.8) {
          actions.restart += 1;
          await call('POST', `${path}/sweep/stop`);
          if (random() < 0.7) await sleep(random() * 120); // inside the reading loop's nap, or just outside
          await call('POST', `${path}/sweep/start`);
        } else if (pick < 0.92) {
          actions.control += 1;
          preamp = preamp === 'on' ? 'off' : 'on';
          await configure({ controls: { preamp } });
        } else {
          actions.dialog += 1; // the settings dialog: stop, look, start again
          await call('POST', `${path}/sweep/stop`);
          await sleep(100);
          await call('GET', `${path}/configuration`);
          await call('POST', `${path}/sweep/start`);
        }
        const device = (await call('GET', '/devices')).body.devices.find((d) => d.id === id);
        if (device?.status?.status === 'failed') {
          note(`device failed after ${JSON.stringify(actions)}: ${device.status.message}`);
          break;
        }
      }

      // -- left alone: this is what the operator watches
      await configure({ startHz: 470e6, stopHz: 636e6 });
      await sleep(400);
      const readsBefore = countReads();
      const arrivalsBefore = arrivals.length;
      const quietFrom = Date.now();
      await sleep(2_000);
      const quietSeconds = (Date.now() - quietFrom) / 1000;
      const readRate = (countReads() - readsBefore) / quietSeconds;
      const quiet = arrivals.slice(arrivalsBefore);
      const gaps = quiet.slice(1).map((t, i) => t - quiet[i]);
      const longestGap = Math.max(0, ...gaps);

      // one reader: a 39 ms sweep read no faster than every 100 ms, plus 30 ms per read
      assert.ok(readRate > (process.env.CI ? 3 : 6), `the analyzer is being read (${readRate.toFixed(1)}/s)`);
      assert.ok(readRate < 15, `one reader, not several: ${readRate.toFixed(1)} reads/s after ${JSON.stringify(actions)}`);
      // shared CI runners pause for longer than a desk machine does
      const slack = process.env.CI ? 2 : 1;
      assert.ok(quiet.length >= 10 / slack, `a steady stream reaches the host (${quiet.length} traces in ${quietSeconds.toFixed(1)} s)`);
      assert.ok(longestGap < 300 * slack, `no stutter when left alone: longest gap ${longestGap} ms`);

      polling = false;
      await poller;
      assert.equal((await call('POST', `${path}/sweep/stop`)).status, 200);
      await sleep(250);
      const afterStop = countReads();
      await sleep(400);
      assert.equal(countReads(), afterStop, 'stop ends every reader');
      assert.equal(fake.state.continuous, false, 'stop stops the analyzer sweeping');

      assert.equal(fake.state.trace, realTrace);
      assert.deepEqual(failures, [], `during ${JSON.stringify(actions)}`);
      assert.equal(fake.state.staleReads, 0, 'no trace read before a restarted sweep had finished');
      assert.equal(fake.state.opcQueries, 0, '*OPC? is never sent');
      assert.equal(effective.stopHz, 636e6);
    } finally {
      await call('DELETE', path);
      await fake.close();
    }
  });
}
