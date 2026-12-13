// Per-lane databases: Postgres gets a cloned database, Redis gets its own
// logical database number. SQLite files are copied by files.js.
import { LaneError, hasCommand, pipe, sh } from './util.js';

const PG_RE = /^postgres(?:ql)?:\/\//i;
const REDIS_RE = /^rediss?:\/\//i;

export function pgDbName(url) {
  try {
    return decodeURIComponent(new URL(url).pathname.replace(/^\//, '')) || null;
  } catch {
    return null;
  }
}

export function withDbName(url, name) {
  const u = new URL(url);
  u.pathname = '/' + encodeURIComponent(name);
  return u.toString();
}

export function laneDbName(orig, laneSlug) {
  const suffix = `_lane_${laneSlug}`;
  return orig.slice(0, 63 - suffix.length) + suffix;
}

/**
 * Look at env vars (merged from every .env file, already port-rewritten)
 * and decide which values must point to a lane-specific database.
 * Returns [{ type, key, from, to, db?, source? }].
 */
export function planDatabases(vars, { laneSlug, index, redis = true, database = 'clone', pgByOrig = new Map(), taken = new Set() }) {
  const plan = [];
  for (const [key, value] of Object.entries(vars)) {
    if (database !== 'none' && PG_RE.test(value)) {
      const orig = pgDbName(value);
      if (!orig) continue;
      let name = pgByOrig.get(orig);
      if (!name) {
        name = laneDbName(orig, laneSlug);
        // Another lane (maybe in another repo, or "feat/a" vs "feat-a") already uses this name.
        if (taken.has(name)) name = laneDbName(orig, `${laneSlug}_${index}`);
      }
      pgByOrig.set(orig, name);
      plan.push({ type: 'postgres', key, from: value, to: withDbName(value, name), source: orig, db: name });
    } else if (redis && REDIS_RE.test(value)) {
      try {
        const u = new URL(value);
        // 0 stays with the main checkout; lanes use 1-15.
        const n = String(1 + ((index - 1) % 15));
        if (u.pathname.replace(/^\//, '') === n) continue;
        u.pathname = '/' + n;
        plan.push({ type: 'redis', key, from: value, to: u.toString(), db: n });
      } catch {}
    }
  }
  return plan;
}

// Query parameters libpq understands. ORMs add their own (Prisma: ?schema=,
// ?connection_limit=, ...) which make psql and pg_dump refuse the URL.
const LIBPQ_PARAMS = new Set([
  'host', 'hostaddr', 'port', 'dbname', 'user', 'password', 'passfile', 'connect_timeout', 'client_encoding',
  'options', 'application_name', 'fallback_application_name', 'keepalives', 'keepalives_idle',
  'keepalives_interval', 'keepalives_count', 'tcp_user_timeout', 'sslmode', 'sslcompression', 'sslcert',
  'sslkey', 'sslpassword', 'sslrootcert', 'sslcrl', 'sslcrldir', 'sslsni', 'requirepeer', 'ssl_min_protocol_version',
  'ssl_max_protocol_version', 'gssencmode', 'krbsrvname', 'gsslib', 'service', 'target_session_attrs',
  'channel_binding', 'load_balance_hosts', 'require_auth', 'sslnegotiation',
]);

export function libpqUrl(url) {
  const u = new URL(url);
  for (const k of [...u.searchParams.keys()]) if (!LIBPQ_PARAMS.has(k)) u.searchParams.delete(k);
  return u.toString();
}

function psql(url, sql) {
  return sh('psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', libpqUrl(url), '-c', sql]);
}

function adminUrl(url) {
  return withDbName(url, 'postgres');
}

const q = (id) => '"' + id.replace(/"/g, '""') + '"';

/** Create the lane's Postgres database. mode: clone | empty. Returns a short description. */
export async function createPostgres(entry, mode) {
  if (!hasCommand('psql')) throw new LaneError('psql is needed to create the lane database (or set "database": "none").');
  const admin = adminUrl(entry.to);
  const exists = sh('psql', ['-X', '-tA', '-d', libpqUrl(admin), '-c', `SELECT 1 FROM pg_database WHERE datname = '${entry.db.replace(/'/g, "''")}'`]);
  if (exists.code !== 0) throw new LaneError(`Cannot reach Postgres for ${entry.key}:\n${exists.stderr.trim()}`);
  if (exists.stdout.trim() === '1') return 'already exists';
  if (mode === 'empty') {
    const r = psql(admin, `CREATE DATABASE ${q(entry.db)}`);
    if (r.code !== 0) throw new LaneError(r.stderr.trim());
    return 'created empty';
  }
  // Fast path: file-level copy. Only works when nobody is connected to the source.
  const fast = psql(admin, `CREATE DATABASE ${q(entry.db)} TEMPLATE ${q(entry.source)}`);
  if (fast.code === 0) return `cloned from ${entry.source}`;
  // Slow path: dump and restore; works while your dev server is running.
  if (!hasCommand('pg_dump')) throw new LaneError(`Could not clone ${entry.source} (${fast.stderr.trim()}) and pg_dump is not installed.`);
  const r = psql(admin, `CREATE DATABASE ${q(entry.db)}`);
  if (r.code !== 0) throw new LaneError(r.stderr.trim());
  try {
    await pipe(
      ['pg_dump', ['--no-owner', '--no-acl', '-d', libpqUrl(entry.from)]],
      ['psql', ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-d', libpqUrl(entry.to)]],
    );
  } catch (e) {
    psql(admin, `DROP DATABASE IF EXISTS ${q(entry.db)}`);
    throw e;
  }
  return `copied from ${entry.source} (pg_dump)`;
}

export function dropPostgres(entry) {
  if (!hasCommand('psql')) return 'skipped (psql not found)';
  const admin = adminUrl(entry.to);
  let r = psql(admin, `DROP DATABASE IF EXISTS ${q(entry.db)} WITH (FORCE)`);
  if (r.code !== 0) r = psql(admin, `DROP DATABASE IF EXISTS ${q(entry.db)}`); // Postgres < 13
  if (r.code !== 0) throw new LaneError(`Could not drop database ${entry.db}:\n${r.stderr.trim()}`);
  return 'dropped';
}
