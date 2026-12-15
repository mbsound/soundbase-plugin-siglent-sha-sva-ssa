// Finding analyzers with nothing typed in. The real thing broadcasts to UDP
// port 111 on every network interface; here a stand-in port mapper on the
// loopback interface plays the part of the network, so nothing leaves this
// machine.

import test from 'node:test';
import assert from 'node:assert/strict';
import { startFakeSHA850A, startFakePortmap } from '../driver/fake-sha850a.js';
import { scanHosts, broadcastPortmap, identify } from '../driver/discovery.js';
import {
  PRODUCTS,
  discoverDevices,
  createSpectrumAnalyzerAdapter,
  setDiscoveryNetworkForTests,
} from '../adapter.js';

const HOST = '127.0.0.1';
const loopback = { name: 'lo', address: HOST, netmask: '255.0.0.0', prefix: 8, broadcast: HOST };
const idnCount = (fake) => fake.state.commandLog.filter((c) => /^\*IDN\?$/i.test(c)).length;

test.afterEach(() => setDiscoveryNetworkForTests(null));

/** One analyzer answering VXI-11, with a port mapper that points at it. */
const onTheNetwork = async (identity, options = {}) => {
  const fake = await startFakeSHA850A({ transport: 'vxi11', identity, ...options });
  const portmap = await startFakePortmap({ corePort: fake.port });
  return { fake, portmap, close: async () => { await portmap.close(); await fake.close(); } };
};

test('the broadcast finds an analyzer nobody typed in, and names it', async () => {
  const net = await onTheNetwork('Siglent Technologies,SVA1015X,SVA1XEAQ000001,3.2.2.5.1R1', { family: 'SVA', maxFrequencyHz: 1.5e9 });
  setDiscoveryNetworkForTests({ nics: [loopback], portmapPort: net.portmap.port });
  try {
    const found = await discoverDevices({});
    assert.equal(found.length, 1);
    assert.deepEqual(found[0], {
      id: `net:${HOST}`,
      name: `SVA1015X SVA1XEAQ000001 (${HOST})`,
      product: PRODUCTS.SVA1015X,
      transport: { kind: 'vxi11', host: HOST },
    });
    // asked who it is, and nothing else: no settings touched on something merely found
    assert.deepEqual(net.fake.state.commandLog, ['*IDN?']);
  } finally {
    await net.close();
  }
});

test('other makes that answer the broadcast are not offered, and are not asked again each round', async () => {
  const net = await onTheNetwork('Rigol Technologies,DSA815,DSA8A000000001,00.01.19');
  setDiscoveryNetworkForTests({ nics: [loopback], portmapPort: net.portmap.port, refreshMs: 0 });
  try {
    assert.deepEqual(await discoverDevices({}), []);
    for (let i = 0; i < 3; i++) {
      await discoverDevices({});
      await new Promise((r) => setTimeout(r, 1_400));
    }
    assert.equal(idnCount(net.fake), 1, 'someone else\'s instrument is identified once, not every round');
  } finally {
    await net.close();
  }
});

test('between rounds the list comes straight back, with nothing sent', async () => {
  const net = await onTheNetwork('Siglent Technologies,SHA852A,SHA8A0000000001,1.8R10');
  setDiscoveryNetworkForTests({ nics: [loopback], portmapPort: net.portmap.port });
  try {
    const first = await discoverDevices({});
    assert.equal(first[0]?.product, PRODUCTS.SHA852A);
    const calls = net.portmap.state.calls;
    const started = Date.now();
    for (let i = 0; i < 20; i++) assert.deepEqual(await discoverDevices({}), first);
    assert.ok(Date.now() - started < 100, 'SoundBase asks once a second; the answer must be instant');
    assert.equal(net.portmap.state.calls, calls, 'no broadcast between rounds');
    assert.equal(idnCount(net.fake), 1);
  } finally {
    await net.close();
  }
});

test('switched off in the settings, nothing is sent and nothing is found', async () => {
  const net = await onTheNetwork('Siglent Technologies,SVA1032X,1,3.2');
  setDiscoveryNetworkForTests({ nics: [loopback], portmapPort: net.portmap.port });
  try {
    assert.deepEqual(await discoverDevices({ autoDiscover: false }), []);
    assert.equal(net.portmap.state.calls, 0);
    assert.equal(idnCount(net.fake), 0);
    // and back on: a different setting is a fresh look
    assert.equal((await discoverDevices({ autoDiscover: true })).length, 1);
  } finally {
    await net.close();
  }
});

test('an analyzer that is open is left alone by later rounds, and stays listed', async () => {
  const net = await onTheNetwork('Siglent Technologies,SVA1015X,1,3.2.2.5.1R1', { family: 'SVA', maxFrequencyHz: 1.5e9 });
  setDiscoveryNetworkForTests({ nics: [loopback], portmapPort: net.portmap.port, refreshMs: 0 });
  const [device] = await discoverDevices({});
  assert.ok(device);
  // a found device carries no typed address: the adapter takes it from the id
  const adapter = createSpectrumAnalyzerAdapter({ id: device.id, product: device.product, config: { port: net.fake.port, connection: 'vxi11' } });
  try {
    // the fake has no port mapper on TCP 111, so the test supplies the port; the host comes from the id
    await adapter.open();
    const asked = idnCount(net.fake);
    net.portmap.state.corePort = 0; // the broadcast now gets no usable answer at all
    for (let i = 0; i < 4; i++) {
      await discoverDevices({});
      await new Promise((r) => setTimeout(r, 1_400));
    }
    assert.equal(idnCount(net.fake), asked, 'no second connection asking questions mid-scan');
    assert.equal((await discoverDevices({}))[0]?.id, device.id, 'still listed while open');
  } finally {
    await adapter.close();
    await net.close();
  }
});

test('an analyzer that stops answering leaves the list after a couple of rounds', async () => {
  const net = await onTheNetwork('Siglent Technologies,SSA3032X,1,2.1.1.6R5', { family: 'SVA', maxFrequencyHz: 3.2e9 });
  setDiscoveryNetworkForTests({ nics: [loopback], portmapPort: net.portmap.port, refreshMs: 0 });
  try {
    assert.equal((await discoverDevices({})).length, 1);
    net.portmap.state.corePort = 0; // switched off
    let listed = 1;
    for (let i = 0; i < 6 && listed; i++) {
      await new Promise((r) => setTimeout(r, 1_400));
      listed = (await discoverDevices({})).length;
    }
    assert.equal(listed, 0);
  } finally {
    await net.close();
  }
});

test('a typed address and the broadcast finding the same analyzer list it once', async () => {
  const net = await onTheNetwork('Siglent Technologies,SVA1075X,1,3.2');
  setDiscoveryNetworkForTests({ nics: [loopback], portmapPort: net.portmap.port });
  try {
    const found = await discoverDevices({ addresses: `${HOST}:${net.fake.port}` });
    assert.equal(found.length, 1);
    assert.equal(found[0].id, `net:${HOST}:${net.fake.port}`, 'the typed address wins');
  } finally {
    await net.close();
  }
});

test('the fallback knocks on one /24 at most, and never on this machine', () => {
  const wide = scanHosts({ address: '10.20.30.40', netmask: '255.255.0.0', prefix: 16 });
  assert.equal(wide.length, 253);
  assert.ok(wide.every((h) => h.startsWith('10.20.30.')));
  assert.ok(!wide.includes('10.20.30.40') && !wide.includes('10.20.30.0') && !wide.includes('10.20.30.255'));
  const small = scanHosts({ address: '192.168.1.5', netmask: '255.255.255.252', prefix: 30 });
  assert.deepEqual(small, ['192.168.1.6']);
  assert.deepEqual(scanHosts({ address: '192.168.1.5', netmask: '255.255.255.255', prefix: 32 }), []);
});

test('a network with nothing on it, or no network at all, is an empty answer and not an error', async () => {
  setDiscoveryNetworkForTests({ nics: [] });
  assert.deepEqual(await discoverDevices({}), []);
  const quiet = await broadcastPortmap(loopback, { waitMs: 300, portmapPort: 9 });
  assert.equal(quiet.size, 0);
  assert.equal(await identify(HOST, { port: 1, timeoutMs: 300 }), null);
});

test('the live scan list offers real analyzers only, not one by-address entry per model', async () => {
  // SoundBase adds an "(by address)" entry for every product of a plugin whose
  // device fields include one called `host`: 18 entries for this plugin. With
  // no such field the list holds only analyzers that were found or typed into
  // the plugin's Analyzer addresses setting, each of which carries its address
  // in its id.
  const { readFile } = await import('node:fs/promises');
  const manifest = JSON.parse(await readFile(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
  assert.ok(!manifest.deviceConfigFields.some((f) => f.id === 'host'));
  assert.deepEqual(manifest.deviceConfigFields.filter((f) => f.required).map((f) => f.id), []);
  assert.ok(manifest.pluginConfigFields.some((f) => f.id === 'addresses'));
});
