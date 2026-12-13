import fs from 'node:fs';
import path from 'node:path';
import { LaneError, readJson } from './util.js';

export const DEFAULTS = {
  portBase: 4100, // lane 1 gets 4100-4109, lane 2 gets 4110-4119, ...
  portsPerLane: 10,
  worktreeDir: '../{repo}.lanes', // relative to the main checkout
  copy: [], // extra untracked files to copy, e.g. "config/master.key", "certs/*.pem"
  ports: {}, // named app ports that are not in any .env, e.g. { "web": 3000 }
  keepPorts: [], // never remap these
  remapPorts: [], // remap these even if they look like infrastructure ports
  database: 'clone', // clone | empty | none
  redis: true, // give each lane its own redis logical database
  env: {}, // extra variables for every lane ({name}, {index}, {port} are expanded)
  setup: [], // shell commands run inside a new lane
  teardown: [], // shell commands run before a lane is removed
};

const FILES = ['agentlanes.json', '.agentlanes.json'];

export function loadConfig(repoRoot) {
  let user = {};
  let source = null;
  for (const f of FILES) {
    const p = path.join(repoRoot, f);
    if (fs.existsSync(p)) {
      user = readJson(p, {});
      source = p;
      break;
    }
  }
  if (!source) {
    const pkg = readJson(path.join(repoRoot, 'package.json'), {});
    if (pkg && typeof pkg.agentlanes === 'object') {
      user = pkg.agentlanes;
      source = 'package.json#agentlanes';
    }
  }
  if (!user || typeof user !== 'object' || Array.isArray(user)) throw new LaneError(`config: ${source} must contain a JSON object`);
  const known = new Set([...Object.keys(DEFAULTS), '$schema']);
  const warnings = Object.keys(user)
    .filter((k) => !known.has(k))
    .map((k) => {
      const close = Object.keys(DEFAULTS).find((d) => d.toLowerCase() === k.toLowerCase());
      return `config: unknown key "${k}"${close ? ` (did you mean "${close}"?)` : ''}`;
    });
  const cfg = { ...DEFAULTS, ...user };
  for (const k of ['setup', 'teardown', 'copy']) if (typeof cfg[k] === 'string') cfg[k] = [cfg[k]];
  if (!['clone', 'empty', 'none'].includes(cfg.database)) {
    throw new LaneError(`config: "database" must be clone, empty or none (got ${JSON.stringify(cfg.database)})`);
  }
  if (!Number.isInteger(cfg.portsPerLane) || cfg.portsPerLane < 1) throw new LaneError('config: "portsPerLane" must be a whole number of at least 1');
  if (!Number.isInteger(cfg.portBase) || cfg.portBase < 1024 || cfg.portBase > 65535) {
    throw new LaneError('config: "portBase" must be a whole number between 1024 and 65535');
  }
  for (const k of ['setup', 'teardown', 'copy', 'keepPorts', 'remapPorts']) {
    if (!Array.isArray(cfg[k])) throw new LaneError(`config: "${k}" must be a list`);
  }
  for (const k of ['ports', 'env']) {
    if (!cfg[k] || typeof cfg[k] !== 'object' || Array.isArray(cfg[k])) throw new LaneError(`config: "${k}" must be an object`);
  }
  for (const [k, v] of Object.entries(cfg.ports)) {
    if (!Number.isInteger(Number(v)) || Number(v) < 1 || Number(v) > 65535) throw new LaneError(`config: ports.${k} must be a port number (got ${JSON.stringify(v)})`);
  }
  cfg.source = source;
  cfg.warnings = warnings;
  return cfg;
}

export function expand(str, vars) {
  return String(str).replace(/\{(\w+)\}/g, (all, k) => (vars[k] !== undefined ? String(vars[k]) : all));
}
