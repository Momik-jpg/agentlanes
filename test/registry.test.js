import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('a lock left behind by a crashed process is taken over at once', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlanes-reg-'));
  process.env.AGENTLANES_HOME = home;
  const { withRegistry, loadRegistry } = await import('../src/registry.js');
  const dead = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf8' }).stdout.trim();
  fs.mkdirSync(path.join(home, 'registry.lock'));
  fs.writeFileSync(path.join(home, 'registry.lock', 'pid'), dead);
  const t = Date.now();
  await withRegistry((reg) => { reg.lanes.push({ name: 'x' }); });
  assert.ok(Date.now() - t < 2000, 'did not wait for the stale lock');
  assert.equal(loadRegistry().lanes.length, 1);
  assert.ok(!fs.existsSync(path.join(home, 'registry.lock')));
});
