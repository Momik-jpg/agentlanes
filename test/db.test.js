import { test } from 'node:test';
import assert from 'node:assert/strict';
import { laneDbName, libpqUrl, planDatabases } from '../src/db.js';

test('planDatabases renames postgres databases and keeps query params', () => {
  const plan = planDatabases(
    { DATABASE_URL: 'postgresql://u:p@localhost:5432/shop?schema=public', OTHER: 'x' },
    { laneSlug: 'feat_a', index: 3 },
  );
  assert.equal(plan.length, 1);
  assert.equal(plan[0].db, 'shop_lane_feat_a');
  assert.equal(plan[0].to, 'postgresql://u:p@localhost:5432/shop_lane_feat_a?schema=public');
});

test('the same source database maps to one lane database', () => {
  const pgByOrig = new Map();
  const a = planDatabases({ A: 'postgres://localhost/app' }, { laneSlug: 'x', index: 1, pgByOrig });
  const b = planDatabases({ B: 'postgres://localhost/app?sslmode=disable' }, { laneSlug: 'x', index: 1, pgByOrig });
  assert.equal(a[0].db, b[0].db);
});

test('redis gets a per-lane logical database, never 0', () => {
  for (const [index, want] of [[1, '1'], [15, '15'], [16, '1']]) {
    const [p] = planDatabases({ REDIS_URL: 'redis://localhost:6379/0' }, { laneSlug: 'x', index });
    assert.equal(p.to, `redis://localhost:6379/${want}`);
  }
  assert.equal(planDatabases({ R: 'redis://localhost' }, { laneSlug: 'x', index: 1, redis: false }).length, 0);
});

test('database: none leaves postgres alone', () => {
  assert.equal(planDatabases({ D: 'postgres://localhost/app' }, { laneSlug: 'x', index: 1, database: 'none' }).length, 0);
});

test('lane database names fit the 63 byte limit', () => {
  assert.ok(laneDbName('a'.repeat(80), 'very_long_lane_name_here').length <= 63);
});

test('libpqUrl drops ORM-only parameters', () => {
  assert.equal(libpqUrl('postgres://localhost/a?schema=public&sslmode=require'), 'postgres://localhost/a?sslmode=require');
});

test('a database name another lane already uses gets the lane index appended', () => {
  const plan = planDatabases({ DATABASE_URL: 'postgres://localhost/app' }, { laneSlug: 'feat_a', index: 7, taken: new Set(['app_lane_feat_a']) });
  assert.equal(plan[0].db, 'app_lane_feat_a_7');
});
