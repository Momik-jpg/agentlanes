import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isEnvFile, isSqliteFile } from '../src/files.js';

test('env file detection skips templates', () => {
  for (const f of ['.env', '.env.local', '.env.development.local', 'api.env']) assert.ok(isEnvFile(f), f);
  for (const f of ['.env.example', '.env.sample', '.env.template', 'env.js', '.envrc']) assert.ok(!isEnvFile(f), f);
});

test('sqlite detection', () => {
  assert.ok(isSqliteFile('dev.db'));
  assert.ok(isSqliteFile('data.sqlite3'));
  assert.ok(!isSqliteFile('db.js'));
});
