import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { planPorts } from '../src/lane.js';

function repoWith(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlanes-cfg-'));
  fs.writeFileSync(path.join(dir, 'agentlanes.json'), JSON.stringify(config));
  return dir;
}

test('unknown config keys produce a warning with a suggestion', () => {
  const cfg = loadConfig(repoWith({ portbase: 5000, setup: 'npm ci' }));
  assert.deepEqual(cfg.setup, ['npm ci']);
  assert.equal(cfg.warnings.length, 1);
  assert.match(cfg.warnings[0], /"portbase".*did you mean "portBase"/);
});

test('invalid config values are rejected with a clear message', () => {
  assert.throws(() => loadConfig(repoWith({ portBase: 80 })), /portBase/);
  assert.throws(() => loadConfig(repoWith({ portsPerLane: 2.5 })), /portsPerLane/);
  assert.throws(() => loadConfig(repoWith({ ports: { web: 'abc' } })), /ports\.web/);
  assert.throws(() => loadConfig(repoWith({ keepPorts: 8080 })), /keepPorts/);
});

test('planPorts keeps existing assignments and fills new ports into free slots', () => {
  const block = [5000, 5001, 5002];
  const first = planPorts(['PORT=3000\nAPI=http://localhost:3002\n'], { ports: {} }, block);
  assert.deepEqual(first.portMap, { 3000: 5000, 3002: 5001 });
  const again = planPorts(['PORT=3000\nX=localhost:3001\nAPI=http://localhost:3002\n'], { ports: {} }, block, first.portMap);
  assert.deepEqual(again.portMap, { 3000: 5000, 3002: 5001, 3001: 5002 });
  assert.throws(() => planPorts(['A_PORT=3010\nB_PORT=3011\nC_PORT=3012\nD_PORT=3013\n'], { ports: {} }, block), /portsPerLane is 3/);
});
