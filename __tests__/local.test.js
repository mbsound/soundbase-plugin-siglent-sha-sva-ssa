// Giving the analyzer back. A Siglent under remote control shows a lock and
// ignores its keys until someone presses Esc, and is left on SoundBase's span
// and settings, so the plugin frees the panel whenever it is not scanning and
// puts the analyzer's own settings back when it lets go.

process.env.SIGLENT_DISCOVERY = 'off';

import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeSHA850A } from '../driver/fake-sha850a.js';
import { createSpectrumAnalyzerAdapter, setIdleRestoreMsForTests } from '../adapter.js';

const HOST = '127.0.0.1';
const SVA = { family: 'SVA', identity: 'Siglent Technologies,SVA1015X,1,3.2.2.5.1R1', maxFrequencyHz: 1.5e9 };
const settle = () => new Promise((r) => setTimeout(r, 150));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const open = async (fake, connection) => {
  const adapter = createSpectrumAnalyzerAdapter(
    {
      id: `net:${HOST}`,
      product: 'plugin:siglent-sha-sva-ssa/sva1015x',
      config: { host: HOST, port: fake.port, connection },
    },
    {}
  );
  adapter.onFatal = () => {};
  await adapter.open();
  return adapter;
};

// --- the front panel ------------------------------------------------------------

test('stopping a scan stops the sweep and gives the front panel back', async () => {
  const fake = await startFakeSHA850A({ ...SVA, transport: 'vxi11' });
  const adapter = await open(fake, 'vxi11');
  try {
    await adapter.applyConfig({ startHz: 470e6, stopHz: 616e6 });
    await adapter.startSweep(() => {});
    await settle();
    assert.equal(fake.state.remote, true, 'scanning is remote control');
    await adapter.stopSweep();
    assert.equal(fake.state.continuous, false);
    assert.equal(fake.state.remote, false);
  } finally {
    await adapter.close();
    await fake.close();
  }
});

test('disconnecting leaves the analyzer sweeping with its front panel free', async () => {
  const fake = await startFakeSHA850A({ ...SVA, transport: 'vxi11' });
  const adapter = await open(fake, 'vxi11');
  await adapter.applyConfig({ startHz: 470e6, stopHz: 616e6 });
  await adapter.startSweep(() => {});
  await settle();
  await adapter.close();
  assert.equal(fake.state.continuous, true);
  assert.equal(fake.state.remote, false);
  await fake.close();
});

test('settings changed while no scan is running do not leave the panel locked', async () => {
  const fake = await startFakeSHA850A({ ...SVA, transport: 'vxi11' });
  const adapter = await open(fake, 'vxi11');
  try {
    await adapter.applyConfig({ startHz: 470e6, stopHz: 700e6 });
    assert.equal(fake.state.remote, false);
  } finally {
    await adapter.close();
    await fake.close();
  }
});

test('an analyzer that refuses the hand-back still stops and disconnects cleanly', async () => {
  const fake = await startFakeSHA850A({ ...SVA, transport: 'vxi11' });
  fake.state.noLocal = true;
  const adapter = await open(fake, 'vxi11');
  await adapter.applyConfig({ startHz: 470e6, stopHz: 616e6 });
  await adapter.startSweep(() => {});
  await settle();
  await adapter.stopSweep();
  assert.equal(fake.state.continuous, false);
  await adapter.close();
  assert.equal(fake.state.continuous, true);
  assert.equal(fake.state.localCalls, 0);
  await fake.close();
});

test('over the SCPI socket there is nothing to send, and nothing unknown is sent', async () => {
  const fake = await startFakeSHA850A({ ...SVA, transport: 'socket' });
  const adapter = await open(fake, 'socket');
  await adapter.applyConfig({ startHz: 470e6, stopHz: 616e6 });
  await adapter.startSweep(() => {});
  await settle();
  await adapter.stopSweep();
  await adapter.close();
  await settle();
  assert.equal(fake.state.continuous, true);
  assert.equal(fake.state.localCalls, 0);
  await fake.close();
});

// --- the analyzer's own settings ------------------------------------------------

/** Set a fake up the way a user might have left their analyzer. */
const userSetup = async () => {
  const fake = await startFakeSHA850A({ ...SVA, transport: 'vxi11' });
  Object.assign(fake.state, { startHz: 88e6, stopHz: 108e6, refLevelDbm: 0, preamp: false });
  return fake;
};
const view = (s) => ({ startHz: s.startHz, stopHz: s.stopHz, refLevelDbm: s.refLevelDbm, preamp: s.preamp });
const USER_VIEW = { startHz: 88e6, stopHz: 108e6, refLevelDbm: 0, preamp: false };
const SOUNDBASE = { startHz: 470e6, stopHz: 616e6, refLevelDbm: -20, controls: { preamp: 'on' } };

test('disconnecting puts the analyzer back on the settings it was found with', async () => {
  const fake = await userSetup();
  const adapter = await open(fake, 'vxi11');
  await adapter.applyConfig(SOUNDBASE);
  await adapter.startSweep(() => {});
  await settle();
  assert.equal(fake.state.startHz, 470e6);
  await adapter.close();
  assert.deepEqual(view(fake.state), USER_VIEW);
  assert.equal(fake.state.continuous, true);
  assert.equal(fake.state.remote, false);
  await fake.close();
});

test('a while after a scan stops the settings go back, and a new scan takes them again', async () => {
  setIdleRestoreMsForTests(200);
  const fake = await userSetup();
  const adapter = await open(fake, 'vxi11');
  try {
    await adapter.applyConfig(SOUNDBASE);
    await adapter.startSweep(() => {});
    await settle();
    await adapter.stopSweep();
    assert.equal(fake.state.startHz, 470e6, 'not yet: a quick restart carries on untouched');
    await wait(500);
    assert.deepEqual(view(fake.state), USER_VIEW);
    assert.equal(fake.state.continuous, true);
    assert.equal(fake.state.remote, false);

    // the user retunes on the front panel while SoundBase is idle
    fake.state.startHz = 100e6;
    fake.state.stopHz = 200e6;
    let traces = 0;
    await adapter.startSweep(() => (traces += 1));
    await wait(400);
    assert.equal(fake.state.startHz, 470e6, 'SoundBase settings are back on without being sent again');
    assert.equal(fake.state.stopHz, 616e6);
    assert.ok(traces > 0);
    await adapter.close();
    assert.equal(fake.state.startHz, 100e6, 'the front-panel change is what gets put back');
    assert.equal(fake.state.stopHz, 200e6);
  } finally {
    setIdleRestoreMsForTests();
    await adapter.close();
    await fake.close();
  }
});

test('starting again inside the wait restores nothing', async () => {
  setIdleRestoreMsForTests(300);
  const fake = await userSetup();
  const adapter = await open(fake, 'vxi11');
  try {
    await adapter.applyConfig(SOUNDBASE);
    await adapter.startSweep(() => {});
    await settle();
    await adapter.stopSweep();
    await adapter.startSweep(() => {});
    await wait(600);
    assert.equal(fake.state.startHz, 470e6);
    assert.equal(fake.state.continuous, true);
  } finally {
    setIdleRestoreMsForTests();
    await adapter.close();
    await fake.close();
  }
});

test('an analyzer found with its sweep stopped is only set sweeping again', async () => {
  // left that way by a session that never gave it back: those are SoundBase's settings
  const fake = await userSetup();
  fake.state.continuous = false;
  const adapter = await open(fake, 'vxi11');
  await adapter.applyConfig(SOUNDBASE);
  await adapter.close();
  assert.equal(fake.state.continuous, true);
  assert.equal(fake.state.startHz, 470e6);
  await fake.close();
});
