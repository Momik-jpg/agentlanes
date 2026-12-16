import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expand, loadConfig } from './config.js';
import { createPostgres, dropPostgres, planDatabases } from './db.js';
import { envToObject, findPorts, rewriteEnv } from './envfile.js';
import { copyFile, findFilesToCopy } from './files.js';
import { addWorktree, branchExists, currentBranch, deleteBranch, mainRepoRoot, pruneWorktrees, removeWorktree, worktreeRoot } from './git.js';
import { allocateIndex, blockFor } from './ports.js';
import { laneForPath, lanesForRepo, loadRegistry, withRegistry } from './registry.js';
import { LaneError, runShell, slug } from './util.js';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;

export function laneDirName(name) {
  return name.replace(/\//g, '-');
}

/**
 * Map every app port found in .env files (plus configured named ports) onto the lane's block.
 * Ports already in `existing` keep their lane port (used by `sync`).
 */
export function planPorts(envTexts, cfg, block, existing = {}) {
  const named = Object.entries(cfg.ports || {}).map(([k, v]) => [k, Number(v)]);
  const found = new Set();
  for (const t of envTexts) for (const p of findPorts(t, { keep: cfg.keepPorts, remap: cfg.remapPorts })) found.add(p);
  for (const [, p] of named) found.add(p);
  const portMap = {};
  for (const [from, to] of Object.entries(existing)) if (block.includes(to)) portMap[from] = to;
  const fresh = [...found].filter((p) => portMap[p] === undefined).sort((a, b) => a - b);
  const free = block.filter((p) => !Object.values(portMap).includes(p));
  if (fresh.length > free.length) {
    const all = [...new Set([...Object.keys(portMap).map(Number), ...found])].sort((a, b) => a - b);
    throw new LaneError(
      `Found ${all.length} app ports (${all.join(', ')}) but portsPerLane is ${block.length}. ` +
        'Raise "portsPerLane" or list ports to leave alone under "keepPorts".',
    );
  }
  fresh.forEach((p, i) => (portMap[p] = free[i]));
  const namedPorts = {};
  for (const [k, p] of named) namedPorts[k] = portMap[p];
  return { portMap, namedPorts };
}

/** The environment variables a process inside the lane should see. */
export function laneEnv(lane, cfg = {}) {
  const vars = {
    LANE_NAME: lane.name,
    LANE_INDEX: String(lane.index),
    LANE_PATH: lane.path,
    LANE_PORT: String(lane.port),
    LANE_PORTS: `${lane.ports[0]}-${lane.ports[lane.ports.length - 1]}`,
    PORT: String(lane.port),
  };
  for (const [k, p] of Object.entries(lane.namedPorts || {})) vars[`LANE_PORT_${slug(k).toUpperCase()}`] = String(p);
  const ctx = { name: lane.name, index: lane.index, port: lane.port, slug: slug(lane.name) };
  for (const [k, v] of Object.entries(cfg.env || {})) vars[k] = expand(v, ctx);
  return vars;
}

/** Postgres database names that other lanes on this machine already use. */
function takenDbNames(reg, repo, name) {
  const out = new Set();
  for (const l of reg.lanes) if (!(l.repo === repo && l.name === name)) for (const d of l.databases || []) out.add(d.db);
  return out;
}

const hash = (text) => crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);

/**
 * Read the main checkout's untracked files and work out the lane's copies:
 * ports moved into the lane's block, database URLs pointed at lane databases.
 */
function planEnv(repo, cfg, { laneSlug, index, block, taken, existingPorts = {}, pgByOrig = new Map() }) {
  const files = findFilesToCopy(repo, { copy: cfg.copy });
  const envTexts = files.env.map((f) => fs.readFileSync(path.join(repo, f), 'utf8'));
  const { portMap, namedPorts } = planPorts(envTexts, cfg, block, existingPorts);
  const mainPort = firstPortVar(envTexts);
  const port = mainPort && portMap[mainPort] ? portMap[mainPort] : block[0];
  const envResults = [];
  const dbPlan = [];
  for (let i = 0; i < files.env.length; i++) {
    const step1 = rewriteEnv(envTexts[i], { portMap });
    const plan = planDatabases(envToObject(step1.text), { laneSlug, index, redis: cfg.redis, database: cfg.database, pgByOrig, taken });
    const replace = Object.fromEntries(plan.map((p) => [p.key, p.to]));
    const step2 = rewriteEnv(step1.text, { replace });
    envResults.push({ file: files.env[i], text: step2.text, changes: [...step1.changes.filter((c) => !(c.key in replace)), ...step2.changes] });
    dbPlan.push(...plan.map((p) => ({ ...p, file: files.env[i] })));
  }
  return { files, portMap, namedPorts, port, envResults, dbPlan };
}

function postgresEntries(dbPlan, mode, known = []) {
  const out = [];
  const seen = new Set(known.map((d) => d.db));
  for (const p of dbPlan) {
    if (p.type !== 'postgres' || seen.has(p.db)) continue;
    seen.add(p.db);
    out.push({ type: 'postgres', key: p.key, source: p.source, db: p.db, from: p.from, to: p.to, mode });
  }
  return out;
}

function writeEnvFiles(dir, envResults) {
  const hashes = {};
  for (const r of envResults) {
    const dest = path.join(dir, r.file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, r.text);
    hashes[r.file] = hash(r.text);
  }
  return hashes;
}

function firstPortVar(texts) {
  for (const t of texts) {
    const v = envToObject(t).PORT;
    if (v && /^\d+$/.test(v.trim())) return Number(v.trim());
  }
  return null;
}

function beginSetup(lane) {
  lane.status = 'setting-up';
  lane.setupRun = crypto.randomUUID();
}

// Hold the registry lock only for state changes, never while running user hooks.
async function runSetup(lane, cfg, opts) {
  const finish = async (status) => {
    await withRegistry((reg) => {
      const current = reg.lanes.find((l) => l.setupRun === lane.setupRun && l.status === 'setting-up');
      if (!current) throw new LaneError('Lane changed during setup. Check `agentlanes ls`.');
      current.status = status;
      delete current.setupRun;
    });
    lane.status = status;
    delete lane.setupRun;
  };
  try {
    const env = { ...process.env, ...laneEnv(lane, cfg) };
    for (const cmd of cfg.setup) {
      opts.log?.(`setup: ${cmd}`);
      const code = await runShell(cmd, { cwd: lane.path, env, stdoutToStderr: opts.stdoutToStderr });
      if (code !== 0) throw new LaneError(`setup command failed (exit ${code}): ${cmd}`);
    }
  } catch (e) {
    await finish('setup-failed');
    throw new LaneError(`${e.message}\nLane kept at ${lane.path}. Fix setup, then run \`agentlanes adopt --retry-setup\` there to rerun all hooks.`);
  }
  await finish('ready');
}

/** Retry only setup in an existing worktree. Never recopy files or recreate databases. */
export async function retrySetup(name, opts = {}) {
  const repo = mainRepoRoot(opts.cwd);
  const dir = worktreeRoot(opts.cwd);
  const cfg = loadConfig(repo);
  for (const warning of cfg.warnings) opts.onConfigWarning?.(warning);
  const lane = await withRegistry((reg) => {
    const current = reg.lanes.find((l) => l.repo === repo && l.path === dir);
    if (!current || (name && current.name !== name) || current.status !== 'setup-failed') {
      throw new LaneError('Run `agentlanes adopt --retry-setup` in a lane with status setup-failed.');
    }
    if (!cfg.setup.length) throw new LaneError('No setup commands configured. Check the main checkout configuration.');
    beginSetup(current);
    return current;
  });
  await runSetup(lane, cfg, opts);
  return lane;
}

/**
 * Create a lane. With opts.adopt, the worktree already exists (made by Claude Code,
 * Cursor, Conductor, ...) and only the environment is set up.
 */
export async function createLane(name, opts = {}) {
  const log = opts.log || (() => {});
  const repo = mainRepoRoot(opts.cwd);
  const cfg = loadConfig(repo);
  for (const warning of cfg.warnings) opts.onConfigWarning?.(warning);
  let dir;
  if (opts.adopt) {
    dir = worktreeRoot(opts.cwd);
    if (dir === repo) throw new LaneError('This is the main checkout. Run `agentlanes adopt` inside a worktree.');
    name = name || path.basename(dir);
  }
  if (!name || !NAME_RE.test(name)) throw new LaneError(`Invalid lane name ${JSON.stringify(name)}. Use letters, digits, . _ - /`);
  const laneSlug = slug(name);
  if (!opts.adopt) {
    const parent = path.resolve(repo, expand(cfg.worktreeDir, { repo: path.basename(repo) }));
    dir = path.join(parent, laneDirName(name));
  }
  const branch = opts.adopt ? currentBranch(dir) : opts.branch || name;

  // Reserve an index while holding the registry lock.
  const reg0 = loadRegistry();
  if (lanesForRepo(reg0, repo).some((l) => l.name === name)) throw new LaneError(`Lane "${name}" already exists. See \`agentlanes ls\`.`);
  let index;
  if (opts.dryRun) {
    index = await allocateIndex(reg0.lanes.map((l) => l.index), cfg);
  } else {
    index = await withRegistry(async (reg) => {
      if (lanesForRepo(reg, repo).some((l) => l.name === name)) throw new LaneError(`Lane "${name}" already exists.`);
      if (opts.adopt && reg.lanes.some((l) => l.path === dir)) throw new LaneError('This worktree already has a lane. See `agentlanes ls`.');
      const i = await allocateIndex(reg.lanes.map((l) => l.index), cfg);
      reg.lanes.push({ name, repo, path: dir, branch, index: i, status: 'creating', createdAt: new Date().toISOString() });
      return i;
    });
  }
  const block = blockFor(index, cfg);

  // What this call created, so a failure half-way can be undone.
  const created = { worktree: false, branch: false, dbs: [] };
  let provisioned = false;
  try {
    if (!opts.adopt && !opts.dryRun) {
      if (fs.existsSync(dir)) throw new LaneError(`${dir} already exists.`);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      created.branch = !branchExists(repo, branch);
      addWorktree(repo, dir, branch, opts.base);
      created.worktree = true;
    }

    const taken = takenDbNames(loadRegistry(), repo, name);
    const { files, portMap, namedPorts, port, envResults, dbPlan } = planEnv(repo, cfg, { laneSlug, index, block, taken });
    const lane = {
      name, repo, path: dir, branch, index, port, ports: block, portMap, namedPorts,
      adopted: !!opts.adopt,
      files: { env: files.env, sqlite: files.sqlite, extra: files.extra },
      databases: postgresEntries(dbPlan, cfg.database),
      createdAt: new Date().toISOString(),
    };
    const redis = dbPlan.filter((p) => p.type === 'redis');
    if (redis.length) lane.redisDb = Number(redis[0].db);

    const result = { lane, cfg, envResults, dbPlan, dryRun: !!opts.dryRun };
    if (opts.dryRun) return result;

    // 3. Write files.
    for (const f of [...files.sqlite, ...files.extra]) {
      if (!fs.existsSync(path.join(dir, f))) copyFile(repo, dir, f);
    }
    lane.files.envHash = writeEnvFiles(dir, envResults);

    // 4. Databases.
    for (const d of lane.databases) {
      log(`creating database ${d.db} ...`);
      d.status = await createPostgres(d, cfg.database);
      if (d.status !== 'already exists') created.dbs.push(d);
    }

    const needsSetup = !opts.noSetup && cfg.setup.length > 0;
    if (needsSetup) beginSetup(lane);
    else lane.status = 'ready';
    await withRegistry((reg) => {
      reg.lanes = reg.lanes.filter((l) => !(l.repo === repo && l.name === name));
      reg.lanes.push(lane);
    });
    provisioned = true; // Setup failures keep the lane and its resources for an explicit retry.
    if (needsSetup) await runSetup(lane, cfg, opts);
    return result;
  } catch (e) {
    if (opts.dryRun || provisioned) throw e;
    // Undo what was created so the next attempt starts clean.
    const undo = [];
    for (const d of created.dbs) {
      try { dropPostgres(d); } catch { undo.push(`drop database ${d.db}`); }
    }
    if (created.worktree) {
      try { removeWorktree(repo, dir, true); } catch { undo.push(`remove ${dir}`); }
    }
    if (created.branch) deleteBranch(repo, branch, true);
    await withRegistry((reg) => {
      reg.lanes = reg.lanes.filter((x) => !(x.repo === repo && x.name === name));
    });
    if (undo.length && e instanceof LaneError) e.message += `\nClean up by hand: ${undo.join(', ')}`;
    throw e;
  }
}

/** Resolve a lane by name (in the current repo) or by the current directory. */
export function findLane(name, cwd = process.cwd()) {
  const reg = loadRegistry();
  if (!name) {
    const l = laneForPath(reg, cwd);
    if (!l) throw new LaneError('Not inside a lane. Pass a lane name or cd into one (see `agentlanes ls`).');
    return l;
  }
  let repo = null;
  try { repo = mainRepoRoot(cwd); } catch {}
  const matches = reg.lanes.filter((l) => l.name === name && (!repo || l.repo === repo));
  if (!matches.length) {
    const elsewhere = repo ? reg.lanes.filter((l) => l.name === name) : [];
    const hint = elsewhere.length ? ` It exists in ${elsewhere.map((l) => l.repo).join(', ')}; run the command there.` : ' See `agentlanes ls`.';
    throw new LaneError(`No lane named "${name}"${repo ? ' in this repository' : ''}.${hint}`);
  }
  if (matches.length > 1) {
    throw new LaneError(`Several repositories have a lane named "${name}" (${matches.map((l) => l.repo).join(', ')}). Run the command inside one of them.`);
  }
  return matches[0];
}

export async function removeLane(lane, opts = {}) {
  if (lane.status === 'setting-up' && !opts.force) throw new LaneError('Setup may still be running. Check the lane before removal.');
  const log = opts.log || (() => {});
  const cfg = fs.existsSync(lane.repo) ? loadConfig(lane.repo) : { teardown: [] };
  const exists = fs.existsSync(lane.path);
  if (exists && !opts.noTeardown && cfg.teardown.length) {
    const env = { ...process.env, ...laneEnv(lane, cfg) };
    for (const cmd of cfg.teardown) {
      log(`teardown: ${cmd}`);
      const code = await runShell(cmd, { cwd: lane.path, env });
      if (code !== 0 && !opts.force) throw new LaneError(`teardown command failed (exit ${code}): ${cmd}. Use --force to continue anyway.`);
    }
  }
  const done = [];
  if (!exists && fs.existsSync(lane.repo)) pruneWorktrees(lane.repo);
  const removeTree = exists && (!lane.adopted || opts.worktree);
  if (removeTree) {
    try {
      removeWorktree(lane.repo, lane.path, opts.force);
    } catch (e) {
      if (/modified or untracked/.test(e.message)) {
        throw new LaneError(`${lane.path} has uncommitted changes. Commit them, or run \`agentlanes rm ${lane.name} --force\` to throw them away.`);
      }
      throw e;
    }
    done.push(`removed worktree ${lane.path}`);
  }
  if (!opts.keepDb) {
    for (const d of lane.databases || []) {
      if (d.type !== 'postgres') continue;
      try {
        done.push(`postgres ${d.db}: ${dropPostgres(d)}`);
      } catch (e) {
        done.push(`postgres ${d.db}: NOT dropped (${e.message.split('\n').pop()})`);
      }
    }
  }
  if (opts.deleteBranch && lane.branch && !lane.adopted) {
    const r = deleteBranch(lane.repo, lane.branch, opts.force);
    done.push(r.code === 0 ? `deleted branch ${lane.branch}` : `kept branch ${lane.branch} (${r.stderr.trim()})`);
  }
  await withRegistry((reg) => {
    reg.lanes = reg.lanes.filter((l) => !(l.repo === lane.repo && l.name === lane.name));
  });
  return done;
}

/**
 * Bring a lane's copied files up to date with the main checkout: .env files are
 * re-copied and re-rewritten (the lane keeps its ports and databases), new
 * SQLite / "copy" files are copied. A lane .env that was edited since agentlanes
 * wrote it is saved as <file>.bak before it is replaced.
 */
export async function syncLane(lane, opts = {}) {
  if (lane.status !== 'ready') throw new LaneError(`Cannot sync a lane with status ${lane.status}. See \`agentlanes ls\`.`);
  const log = opts.log || (() => {});
  if (!fs.existsSync(lane.path)) throw new LaneError(`${lane.path} does not exist. Run \`agentlanes prune\`.`);
  const cfg = loadConfig(lane.repo);
  const pgByOrig = new Map((lane.databases || []).map((d) => [d.source, d.db]));
  const taken = takenDbNames(loadRegistry(), lane.repo, lane.name);
  const plan = planEnv(lane.repo, cfg, {
    laneSlug: slug(lane.name), index: lane.index, block: lane.ports, taken, pgByOrig, existingPorts: lane.portMap || {},
  });
  const oldHashes = (lane.files && lane.files.envHash) || {};
  const report = { updated: [], unchanged: [], backups: [], copied: [], databases: [] };
  const toWrite = [];
  for (const r of plan.envResults) {
    const dest = path.join(lane.path, r.file);
    const current = fs.existsSync(dest) ? fs.readFileSync(dest, 'utf8') : null;
    if (current === r.text) { report.unchanged.push(r.file); continue; }
    report.updated.push(r.file);
    if (current !== null && oldHashes[r.file] !== hash(current)) report.backups.push(`${r.file}.bak`);
    toWrite.push({ r, dest, current });
  }
  for (const f of [...plan.files.sqlite, ...plan.files.extra]) if (!fs.existsSync(path.join(lane.path, f))) report.copied.push(f);
  const newDbs = postgresEntries(plan.dbPlan, cfg.database, lane.databases || []);
  report.databases = newDbs.map((d) => d.db);
  const updated = {
    ...lane, portMap: plan.portMap, namedPorts: plan.namedPorts,
    files: { ...lane.files, env: plan.files.env, sqlite: plan.files.sqlite, extra: plan.files.extra },
    databases: [...(lane.databases || []), ...newDbs],
  };
  const changes = plan.envResults.filter((r) => report.updated.includes(r.file));
  if (opts.dryRun) return { lane: updated, report, envResults: changes, dryRun: true };

  for (const { r, dest, current } of toWrite) {
    if (current !== null && report.backups.includes(`${r.file}.bak`)) fs.writeFileSync(`${dest}.bak`, current);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, r.text);
  }
  for (const f of report.copied) copyFile(lane.repo, lane.path, f);
  updated.files.envHash = Object.fromEntries(plan.envResults.map((r) => [r.file, hash(r.text)]));
  for (const d of newDbs) {
    log(`creating database ${d.db} ...`);
    d.status = await createPostgres(d, cfg.database);
  }
  await withRegistry((reg) => {
    const i = reg.lanes.findIndex((l) => l.repo === lane.repo && l.name === lane.name);
    if (i < 0 || reg.lanes[i].createdAt !== lane.createdAt || reg.lanes[i].status !== 'ready') {
      throw new LaneError('Lane changed during sync. Check `agentlanes ls`.');
    }
    reg.lanes[i] = updated;
  });
  return { lane: updated, report, envResults: changes, dryRun: false };
}
