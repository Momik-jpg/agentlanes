// Parse and rewrite dotenv files without losing comments, ordering or quoting.

// Ports that usually belong to shared infrastructure (databases, caches, queues).
// They are NOT remapped by default: the lane gets its own *database* instead.
export const INFRA_PORTS = new Set([
  5432, // postgres
  3306, // mysql / mariadb
  6379, // redis
  27017, // mongodb
  9200, // elasticsearch
  5672, // rabbitmq
  15672, // rabbitmq ui
  11211, // memcached
  1433, // mssql
  9000, // minio / clickhouse
  4222, // nats
  2181, // zookeeper
  9092, // kafka
]);

const LINE_RE = /^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_.-]*)(\s*=\s*)(.*)$/;
const HOST_PORT_RE = /((?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|host\.docker\.internal)):(\d{2,5})\b/g;

/** Split a raw value into { quote, inner, trailing } so we can edit the inner text. */
export function splitValue(raw) {
  const m = raw.match(/^(['"`])(.*)\1(\s*(?:#.*)?)$/);
  if (m) return { quote: m[1], inner: m[2], trailing: m[3] };
  const hash = raw.search(/\s#/);
  if (hash >= 0) return { quote: '', inner: raw.slice(0, hash), trailing: raw.slice(hash) };
  return { quote: '', inner: raw, trailing: '' };
}

/** Parse dotenv text into a list of lines; entries carry key and value. */
export function parseEnv(text) {
  return text.split(/\r?\n/).map((line) => {
    const m = line.match(LINE_RE);
    if (!m || line.trimStart().startsWith('#')) return { line };
    const { quote, inner, trailing } = splitValue(m[4]);
    return { line, prefix: m[1], key: m[2], eq: m[3], quote, value: inner, trailing };
  });
}

export function envToObject(text) {
  const out = {};
  for (const l of parseEnv(text)) if (l.key) out[l.key] = l.value;
  return out;
}

function isPortKey(key) {
  return /(^|_)PORT$/i.test(key);
}

/**
 * Find every app port mentioned in the env text, in ascending order.
 * Infra ports (postgres, redis, ...) are skipped unless listed in `remap`.
 */
export function findPorts(text, { keep = [], remap = [] } = {}) {
  const keepSet = new Set(keep.map(Number));
  const remapSet = new Set(remap.map(Number));
  const ports = new Set();
  const consider = (p) => {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 1 || n > 65535) return;
    if (keepSet.has(n)) return;
    if (INFRA_PORTS.has(n) && !remapSet.has(n)) return;
    ports.add(n);
  };
  for (const l of parseEnv(text)) {
    if (!l.key) continue;
    if (isPortKey(l.key) && /^\d{2,5}$/.test(l.value.trim())) consider(l.value.trim());
    for (const m of l.value.matchAll(HOST_PORT_RE)) consider(m[2]);
  }
  return [...ports].sort((a, b) => a - b);
}

/**
 * Rewrite env text.
 *  - portMap: { oldPort: newPort } applied to *_PORT values and host:port pairs
 *  - replace: { KEY: newValue } replaces whole values (e.g. DATABASE_URL)
 *  - append:  { KEY: value } added at the end if KEY is not present
 * Returns { text, changes: [{ key, from, to }] }
 */
export function rewriteEnv(text, { portMap = {}, replace = {}, append = {} } = {}) {
  const changes = [];
  const seen = new Set();
  const lines = parseEnv(text).map((l) => {
    if (!l.key) return l.line;
    seen.add(l.key);
    let v = l.value;
    if (Object.prototype.hasOwnProperty.call(replace, l.key)) {
      v = String(replace[l.key]);
    } else {
      if (isPortKey(l.key) && portMap[v.trim()] !== undefined) v = String(portMap[v.trim()]);
      v = v.replace(HOST_PORT_RE, (all, host, port) =>
        portMap[port] !== undefined ? `${host}:${portMap[port]}` : all,
      );
    }
    if (v === l.value) return l.line;
    changes.push({ key: l.key, from: l.value, to: v });
    return `${l.prefix}${l.key}${l.eq}${l.quote}${v}${l.quote}${l.trailing}`;
  });
  const extra = Object.entries(append).filter(([k]) => !seen.has(k));
  if (extra.length) {
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    lines.push('', '# added by agentlanes');
    for (const [k, v] of extra) {
      lines.push(`${k}=${v}`);
      changes.push({ key: k, from: null, to: String(v) });
    }
    lines.push('');
  }
  return { text: lines.join('\n'), changes };
}
