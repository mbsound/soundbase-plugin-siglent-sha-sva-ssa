// Exercise the production entrypoint in a separate process against a fake LAN analyzer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startFakeSHA850A } from '../driver/fake-sha850a.js';

// tests must not go looking on whatever network this machine is on
process.env.SIGLENT_DISCOVERY = 'off';

const main = fileURLToPath(new URL('../main.js', import.meta.url));

test('a child plugin boots, opens a configured analyzer, and serves a sweep', { timeout: 20_000 }, async (t) => {
  const fake = await startFakeSHA850A();
  const child = spawn(process.execPath, [main], { stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await exited;
    }
    await fake.close();
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const port = await new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`No plugin handshake: ${stderr}`)), 10_000);
    child.once('error', (err) => { clearTimeout(timer); reject(err); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Plugin exited ${code}: ${stderr}`)); });
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const line = output.split('\n').find((s) => s.startsWith('SB_PLUGIN_READY '));
      if (line) {
        clearTimeout(timer);
        try { resolve(JSON.parse(line.slice('SB_PLUGIN_READY '.length)).port); }
        catch (err) { reject(err); }
      }
    });
  });
  const base = `http://127.0.0.1:${port}`;
  const api = async (method, path, body) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    const data = await response.json();
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(data)}`);
    return data;
  };
  const id = `net:127.0.0.1:${fake.port}`;
  const path = `/devices/${encodeURIComponent(id)}`;
  await api('POST', '/devices', { id, product: 'plugin:siglent-sha-sva-ssa/sha852a', config: { host: '127.0.0.1', port: fake.port, connection: 'socket' } });
  const applied = await api('POST', `${path}/configuration`, { startHz: 470_000_000, stopHz: 616_000_000, pointCount: 401, rbwHz: 100_000 });
  await api('POST', `${path}/sweep/start`);
  const trace = await api('GET', `${path}/trace`);
  assert.equal(trace.pointCount, applied.pointCount);
  assert.equal(trace.amplitudesDbm.length, applied.pointCount);
  assert.equal(trace.startHz, applied.startHz);
  assert.equal(trace.stopHz, applied.stopHz);
  assert.ok(trace.amplitudesDbm.every(Number.isFinite));
  await api('POST', `${path}/sweep/stop`);
});
