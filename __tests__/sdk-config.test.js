import test from 'node:test';
import assert from 'node:assert/strict';
import { SpectrumAnalyzerSession } from '../node_modules/@soundbase/plugin-shell/src/spectrumAnalyzerSession.js';

// tests must not go looking on whatever network this machine is on
process.env.SIGLENT_DISCOVERY = 'off';

test('the session reports automatic bandwidth when the analyzer did not accept manual bandwidth', async () => {
  const adapter = {
    async applyConfig() {
      return { startHz: 470e6, stopHz: 471e6, pointCount: 401,
        refLevelDbm: -20, resolved: { rbwHz: 3000, vbwHz: 10000 } };
    },
  };
  const session = new SpectrumAnalyzerSession({ ensureAdapter: async () => adapter, log: () => {} });
  const effective = await session.applyConfig({ rbwHz: 100, vbwHz: 100, refLevelDbm: 80 });
  assert.equal(effective.rbwHz, undefined);
  assert.equal(effective.vbwHz, undefined);
  assert.equal(effective.refLevelDbm, -20);
  assert.equal(effective.resolved.rbwHz, 3000);
  assert.equal(effective.resolved.vbwHz, 10000);
});
