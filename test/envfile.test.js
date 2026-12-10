import { test } from 'node:test';
import assert from 'node:assert/strict';
import { envToObject, findPorts, rewriteEnv } from '../src/envfile.js';

const sample = `# comment stays
PORT=3000
export API_URL="http://localhost:3001/api" # trailing comment
CORS=http://127.0.0.1:3000,http://localhost:5173
DATABASE_URL=postgres://u:p@localhost:5432/app
REDIS_URL=redis://localhost:6379
SECRET='abc:3000'
`;

test('findPorts finds app ports and skips infrastructure ports', () => {
  assert.deepEqual(findPorts(sample), [3000, 3001, 5173]);
});

test('findPorts honours keep and remap', () => {
  assert.deepEqual(findPorts(sample, { keep: [5173], remap: [6379] }), [3000, 3001, 6379]);
});

test('rewriteEnv remaps ports and keeps formatting', () => {
  const { text, changes } = rewriteEnv(sample, { portMap: { 3000: 4100, 3001: 4101, 5173: 4102 } });
  assert.match(text, /^# comment stays$/m);
  assert.match(text, /^PORT=4100$/m);
  assert.match(text, /^export API_URL="http:\/\/localhost:4101\/api" # trailing comment$/m);
  assert.match(text, /^CORS=http:\/\/127\.0\.0\.1:4100,http:\/\/localhost:4102$/m);
  assert.match(text, /^DATABASE_URL=postgres:\/\/u:p@localhost:5432\/app$/m);
  assert.match(text, /^SECRET='abc:3000'$/m, 'non-host values are left alone');
  assert.equal(changes.length, 3);
});

test('rewriteEnv replaces and appends values', () => {
  const { text } = rewriteEnv('A=1\nB=2\n', { replace: { B: 'x' }, append: { C: '3', A: 'no' } });
  assert.equal(envToObject(text).B, 'x');
  assert.equal(envToObject(text).C, '3');
  assert.equal(envToObject(text).A, '1');
});

test('envToObject handles quotes and comments', () => {
  const o = envToObject(`A="x # y"\nB=z # c\n# C=1\nexport D='q'`);
  assert.deepEqual(o, { A: 'x # y', B: 'z', D: 'q' });
});
