import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { allocateIndex, blockFor, isPortFree } from '../src/ports.js';

const cfg = { portBase: 47100, portsPerLane: 5 };

test('blockFor lays lanes out side by side', () => {
  assert.deepEqual(blockFor(1, cfg), [47100, 47101, 47102, 47103, 47104]);
  assert.deepEqual(blockFor(3, cfg)[0], 47110);
});

test('allocateIndex skips reserved indexes and busy ports', async () => {
  const srv = net.createServer().listen(47102, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  try {
    assert.equal(await isPortFree(47102), false);
    // index 1 is busy (47102 in use), 2 is reserved -> 3
    assert.equal(await allocateIndex([2], cfg), 3);
  } finally {
    srv.close();
  }
});
