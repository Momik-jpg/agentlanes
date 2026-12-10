import fs from 'node:fs';
import path from 'node:path';
import { expand, loadConfig } from './config.js';
import { createPostgres, dropPostgres, planDatabases } from './db.js';
import { envToObject, findPorts, rewriteEnv } from './envfile.js';
import { copyFile, findFilesToCopy } from './files.js';
import { addWorktree, currentBranch, deleteBranch, mainRepoRoot, removeWorktree, worktreeRoot } from './git.js';
import { allocateIndex, blockFor } from './ports.js';
import { laneForPath, lanesForRepo, loadRegistry, withRegistry } from './registry.js';
import { LaneError, runShell, slug } from './util.js';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]*$/;

export function laneDirName(name) {
  return name.replace(/\//g, '-');
}

/** Map every app port found in .env files (plus configured named ports) onto the lane's block. */
export function planPorts(envTexts, cfg, block) {
  const named = Object.entries(cfg.ports || {}).map(([k, v]) => [k, Number(v)]);
  const found = new Set();
  for (const t of envTexts) for (const p of findPorts(t, { keep: cfg.keepPorts, remap: cfg.remapPorts })) found.add(p);
  for (const [, p] of named) found.add(p);
  const ordered = [...found].sort((a, b) => a - b);
  if (ordered.length > block.length) {
    throw new LaneError(
      `Found ${ordered.length} app ports (${ordered.join(', ')}) but portsPerLane is ${block.length}. ` +
        'Raise "portsPerLane" or list ports to leave alone under "keepPorts".',
    );
  }
  const portMap = {};
  ordered.forEach((p, i) => (portMap[p] = block[i]));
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

function firstPortVar(texts) {
  for (const t of texts) {
    const v = envToObject(t).PORT;
    if (v && /^\d+$/.test(v.trim())) return Number(v.trim());
  }
  return null;
}

/**
 * Create a lane. With opts.adopt, the worktree already exists (made by Claude Code,
 * Cursor, Conductor, ...) and only the environment is set up.
 */
export async function createLane(name, opts = {}) {
  const log = opts.log || (() => {});
  const repo = mainRepoRoot(opts.cwd);
  const cfg = loadConfig(repo);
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
      const i = await allocateIndex(reg.lanes.map((l) => l.index), cfg);
      reg.lanes.push({ name, repo, path: dir, branch, index: i, status: 'creating', createdAt: new Date().toISOString() });
      return i;
    });
  }
  const block = blockFor(index, cfg);

  try {
    if (!opts.adopt && !opts.dryRun) {
      if (fs.existsSync(dir)) throw new LaneError(`${dir} already exists.`);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      addWorktree(repo, dir, branch, opts.base);
    }

    // 1. Files a fresh checkout is missing.
    const files = findFilesToCopy(repo, { copy: cfg.copy });
    const envTexts = files.env.map((f) => fs.readFileSync(path.join(repo, f), 'utf8'));
    const { portMap, namedPorts } = planPorts(envTexts, cfg, block);
    const mainPort = firstPortVar(envTexts);
    const port = mainPort && portMap[mainPort] ? portMap[mainPort] : block[0];

    // 2. Rewrite every .env file: ports first, then database URLs.
    const pgByOrig = new Map();
    const envResults = [];
    const dbPlan = [];
    for (let i = 0; i < files.env.length; i++) {
      const step1 = rewriteEnv(envTexts[i], { portMap });
      const plan = planDatabases(envToObject(step1.text), { laneSlug, index, redis: cfg.redis, database: cfg.database, pgByOrig });
      const replace = Object.fromEntries(plan.map((p) => [p.key, p.to]));
      const step2 = rewriteEnv(step1.text, { replace });
      envResults.push({ file: files.env[i], text: step2.text, changes: [...step1.changes.filter((c) => !(c.key in replace)), ...step2.changes] });
      dbPlan.push(...plan.map((p) => ({ ...p, file: files.env[i] })));
    }

    const lane = {
      name, repo, path: dir, branch, index, port, ports: block, portMap, namedPorts,
      adopted: !!opts.adopt,
      files: { env: files.env, sqlite: files.sqlite, extra: files.extra },
      databases: [],
      createdAt: new Date().toISOString(),
    };
    const seenDb = new Set();
    for (const p of dbPlan) {
      if (p.type !== 'postgres' || seenDb.has(p.db)) continue;
      seenDb.add(p.db);
      lane.databases.push({ type: 'postgres', key: p.key, source: p.source, db: p.db, from: p.from, to: p.to, mode: cfg.database });
    }
    const redis = dbPlan.filter((p) => p.type === 'redis');
    if (redis.length) lane.redisDb = Number(redis[0].db);

    const result = { lane, cfg, envResults, dbPlan, dryRun: !!opts.dryRun };
    if (opts.dryRun) return result;

    // 3. Write files.
    for (const f of [...files.sqlite, ...files.extra]) {
      if (!fs.existsSync(path.join(dir, f))) copyFile(repo, dir, f);
    }
    for (const r of envResults) {
      const dest = path.join(dir, r.file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, r.text);
    }

    // 4. Databases.
    for (const d of lane.databases) {
      log(`creating database ${d.db} ...`);
      d.status = await createPostgres(d, cfg.database);
    }

    lane.status = 'ready';
    await withRegistry((reg) => {
      reg.lanes = reg.lanes.filter((l) => !(l.repo === repo && l.name === name));
      reg.lanes.push(lane);
    });

    // 5. Setup hooks.
    if (!opts.noSetup && cfg.setup.length) {
      const env = { ...process.env, ...laneEnv(lane, cfg) };
      for (const cmd of cfg.setup) {
        log(`setup: ${cmd}`);
        const code = await runShell(cmd, { cwd: dir, env, stdoutToStderr: opts.stdoutToStderr });
        if (code !== 0) throw new LaneError(`setup command failed (exit ${code}): ${cmd}\nThe lane exists; fix the problem and re-run it, or remove the lane with \`agentlanes rm ${name}\`.`);
      }
    }
    return result;
  } catch (e) {
    if (!opts.dryRun) {
      await withRegistry((reg) => {
        const l = reg.lanes.find((x) => x.repo === repo && x.name === name);
        if (l && l.status !== 'ready') l.status = 'error';
      });
    }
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
  if (!matches.length) throw new LaneError(`No lane named "${name}"${repo ? ' in this repository' : ''}.`);
  return matches[0];
}

export async function removeLane(lane, opts = {}) {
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
      if (d.type === 'postgres') done.push(`postgres ${d.db}: ${dropPostgres(d)}`);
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
