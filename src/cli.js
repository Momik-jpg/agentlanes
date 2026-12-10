import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DEFAULTS, loadConfig } from './config.js';
import { deleteBranch, mainRepoRoot, removeWorktree } from './git.js';
import { createLane, findLane, laneEnv, removeLane } from './lane.js';
import { laneForPath, lanesForRepo, loadRegistry, withRegistry } from './registry.js';
import { LaneError, color as C } from './util.js';
import { dropPostgres } from './db.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const HELP = `${C.bold('agentlanes')} ${VERSION} - one isolated dev environment per git worktree

${C.bold('Usage')}
  agentlanes new <name> [--base <ref>] [--branch <b>] [--run <cmd>] [--dry-run]
  agentlanes adopt [name]          set up the worktree you are in (made by Claude Code, Cursor, ...)
  agentlanes ls [--all] [--json]   list lanes
  agentlanes info [name] [--json]  ports, databases and path of a lane
  agentlanes env [name]            print the lane's variables as shell exports
  agentlanes run [name] -- <cmd>   run a command with the lane's variables
  agentlanes path <name>           print the lane's directory:  cd "$(agentlanes path foo)"
  agentlanes rm [name] [--force] [--delete-branch] [--keep-db]
  agentlanes prune [--drop-db]     forget lanes whose directory is gone
  agentlanes init                  write an agentlanes.json with the defaults
  agentlanes hook claude-create    Claude Code WorktreeCreate hook (reads JSON on stdin)
  agentlanes hook claude-remove    Claude Code WorktreeRemove hook

${C.bold('What a lane gets')}
  - its own git worktree and branch
  - a free block of ports; every localhost port in your .env files is moved into it
  - copies of untracked .env files, SQLite databases and files listed under "copy"
  - its own Postgres database (cloned) and Redis logical database
  - LANE_NAME, LANE_PORT, PORT, ... when started through \`agentlanes run\`

Docs: https://github.com/Momik-jpg/agentlanes`;

const VALUE_FLAGS = new Set(['base', 'branch', 'run']);

export function parseArgs(argv) {
  const out = { _: [], flags: {}, rest: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out.rest = argv.slice(i + 1); break; }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) out.flags[k] = v;
      else if (VALUE_FLAGS.has(k)) out.flags[k] = argv[++i];
      else out.flags[k] = true;
    } else if (a === '-h') out.flags.help = true;
    else if (a === '-v') out.flags.version = true;
    else if (a === '-f') out.flags.force = true;
    else out._.push(a);
  }
  return out;
}

function rel(p) {
  const r = path.relative(process.cwd(), p);
  return r && !r.startsWith('..' + path.sep + '..' + path.sep + '..') ? r : p;
}

function portLines(lane, envResults = []) {
  const users = {};
  for (const r of envResults) {
    for (const c of r.changes) {
      for (const [from, to] of Object.entries(lane.portMap)) {
        if (c.to && c.to.includes(String(to)) && c.from && c.from.includes(from)) (users[from] ||= new Set()).add(c.key);
      }
    }
  }
  const named = Object.fromEntries(Object.entries(lane.namedPorts || {}).map(([k, v]) => [v, k]));
  return Object.entries(lane.portMap).map(([from, to]) => {
    const who = [...(users[from] || [])];
    if (named[to]) who.unshift(`"${named[to]}"`);
    return `${from} ${C.dim('->')} ${C.green(to)}${who.length ? C.dim('  ' + who.join(', ')) : ''}`;
  });
}

function printLane(res, print = console.log) {
  const { lane, dryRun, envResults = [], dbPlan = [] } = res;
  const pad = (s) => C.dim(s.padEnd(10));
  print(
    dryRun
      ? `${C.yellow('dry run')} - nothing was changed. Lane ${C.bold(lane.name)} would get:`
      : `${C.green('✔')} lane ${C.bold(lane.name)} is ready ${C.dim(`(#${lane.index})`)}`,
  );
  print(`  ${pad('path')}${rel(lane.path)}`);
  print(`  ${pad('branch')}${lane.branch}${lane.adopted ? C.dim(' (adopted worktree)') : ''}`);
  print(`  ${pad('ports')}${lane.ports[0]}-${lane.ports[lane.ports.length - 1]}  ${C.dim('PORT=' + lane.port)}`);
  for (const l of portLines(lane, envResults)) print(`  ${pad('')}${l}`);
  const files = [...lane.files.env, ...lane.files.extra];
  if (files.length) print(`  ${pad('copied')}${files.join(', ')}`);
  let first = true;
  const db = (s) => { print(`  ${pad(first ? 'data' : '')}${s}`); first = false; };
  for (const d of lane.databases) db(`postgres  ${d.source} ${C.dim('->')} ${C.green(d.db)}${d.status ? C.dim('  ' + d.status) : ''}`);
  if (lane.redisDb !== undefined) db(`redis     db ${C.green(lane.redisDb)}  ${C.dim(dbPlan.filter((p) => p.type === 'redis').map((p) => p.key).join(', '))}`);
  for (const f of lane.files.sqlite) db(`sqlite    ${f} ${C.dim('(copied)')}`);
  if (!dryRun) {
    print('');
    print(`  ${C.cyan(`cd ${JSON.stringify(rel(lane.path))} && agentlanes run -- <your dev command>`)}`);
  }
}

function table(rows) {
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).replace(/\x1b\[\d+m/g, '').length)));
  return rows.map((r) => r.map((c, i) => String(c) + ' '.repeat(w[i] - String(c).replace(/\x1b\[\d+m/g, '').length)).join('  ').trimEnd()).join('\n');
}

function requireRest(args, cmd) {
  if (!args.rest || !args.rest.length) throw new LaneError(`Usage: agentlanes ${cmd} [name] -- <command>`);
}

export async function main(argv) {
  const args = parseArgs(argv);
  const [cmd, ...pos] = args._;
  const log = (m) => process.stderr.write(C.dim(`  ${m}\n`));
  if (args.flags.version) return console.log(VERSION);
  if (!cmd || args.flags.help || cmd === 'help') return console.log(HELP);

  switch (cmd) {
    case 'adopt': {
      const existing = laneForPath(loadRegistry(), process.cwd());
      if (existing && existing.status === 'ready') {
        if (args.flags.json) console.log(JSON.stringify(existing, null, 2));
        else if (!args.flags.quiet) printLane({ lane: existing, dryRun: false });
        return 0;
      }
    }
    // falls through
    case 'new':
    case 'create': {
      const res = await createLane(pos[0], {
        adopt: cmd === 'adopt',
        base: args.flags.base,
        branch: args.flags.branch,
        dryRun: !!args.flags['dry-run'],
        noSetup: !!args.flags['no-setup'],
        log,
      });
      if (args.flags.json) console.log(JSON.stringify(res.lane, null, 2));
      else printLane(res);
      if (args.flags.run && !res.dryRun) {
        return exec(res.lane, args.flags.run, { shell: true });
      }
      return 0;
    }
    case 'ls':
    case 'list': {
      const reg = loadRegistry();
      let lanes = reg.lanes;
      if (!args.flags.all) {
        try { lanes = lanesForRepo(reg, mainRepoRoot()); } catch { /* outside a repo: show all */ }
      }
      lanes = [...lanes].sort((a, b) => a.index - b.index);
      if (args.flags.json) return console.log(JSON.stringify(lanes, null, 2));
      if (!lanes.length) return console.log('No lanes yet. Create one with: agentlanes new <name>');
      const rows = [['NAME', 'PORTS', 'BRANCH', 'DATA', 'PATH'].map(C.dim)];
      for (const l of lanes) {
        const gone = !fs.existsSync(l.path);
        const data = [...(l.databases || []).map((d) => d.db), ...(l.redisDb !== undefined ? [`redis/${l.redisDb}`] : [])].join(' ') || '-';
        const status = l.status !== 'ready' ? C.red(` [${l.status}]`) : gone ? C.red(' [missing]') : '';
        rows.push([C.bold(l.name) + status, l.ports ? `${l.ports[0]}-${l.ports[l.ports.length - 1]}` : '-', l.branch || '-', data, rel(l.path)]);
      }
      return console.log(table(rows));
    }
    case 'info': {
      const lane = findLane(pos[0]);
      if (args.flags.json) return console.log(JSON.stringify({ ...lane, env: laneEnv(lane, loadConfig(lane.repo)) }, null, 2));
      printLane({ lane, dryRun: false });
      return 0;
    }
    case 'env': {
      const lane = findLane(pos[0]);
      const env = laneEnv(lane, loadConfig(lane.repo));
      for (const [k, v] of Object.entries(env)) console.log(`export ${k}=${shellQuote(v)}`);
      return 0;
    }
    case 'run':
    case 'exec': {
      requireRest(args, cmd);
      return exec(findLane(pos[0]), args.rest, {});
    }
    case 'path': {
      console.log(findLane(pos[0]).path);
      return 0;
    }
    case 'rm':
    case 'remove': {
      const lane = findLane(pos[0]);
      const done = await removeLane(lane, {
        force: !!args.flags.force,
        keepDb: !!args.flags['keep-db'],
        deleteBranch: !!args.flags['delete-branch'],
        worktree: !!args.flags.worktree,
        log,
      });
      console.log(`${C.green('✔')} removed lane ${C.bold(lane.name)}`);
      for (const d of done) console.log(`  ${C.dim(d)}`);
      if (!args.flags['delete-branch'] && !lane.adopted) console.log(`  ${C.dim(`kept branch ${lane.branch} (use --delete-branch to delete it)`)}`);
      return 0;
    }
    case 'prune': {
      const gone = await withRegistry((reg) => {
        const g = reg.lanes.filter((l) => !fs.existsSync(l.path));
        reg.lanes = reg.lanes.filter((l) => fs.existsSync(l.path));
        return g;
      });
      for (const l of gone) {
        console.log(`forgot ${C.bold(l.name)} ${C.dim(l.path)}`);
        if (args.flags['drop-db']) for (const d of l.databases || []) console.log(`  postgres ${d.db}: ${dropPostgres(d)}`);
      }
      if (!gone.length) console.log('Nothing to prune.');
      return 0;
    }
    case 'init': {
      const repo = mainRepoRoot();
      const file = path.join(repo, 'agentlanes.json');
      if (fs.existsSync(file)) throw new LaneError(`${rel(file)} already exists.`);
      const { portBase, portsPerLane, database, copy, ports, setup, teardown } = DEFAULTS;
      fs.writeFileSync(file, JSON.stringify({ portBase, portsPerLane, database, copy, ports, setup, teardown }, null, 2) + '\n');
      console.log(`${C.green('✔')} wrote ${rel(file)}`);
      return 0;
    }
    case 'hook':
      return hook(pos[0], log);
    default:
      throw new LaneError(`Unknown command "${cmd}". Run \`agentlanes --help\`.`);
  }
}

function shellQuote(v) {
  return /^[\w@%+=:,./-]+$/.test(v) ? v : `'${String(v).replace(/'/g, `'\\''`)}'`;
}

function exec(lane, command, { shell }) {
  const env = { ...process.env, ...laneEnv(lane, loadConfig(lane.repo)) };
  const cwd = process.cwd().startsWith(lane.path) ? process.cwd() : lane.path;
  return new Promise((resolve) => {
    const child = shell
      ? spawn(command, { cwd, env, stdio: 'inherit', shell: true })
      : spawn(command[0], command.slice(1), { cwd, env, stdio: 'inherit', shell: process.platform === 'win32' });
    for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));
    child.on('error', (e) => {
      console.error(C.red(`agentlanes: ${e.message}`));
      resolve(127);
    });
    child.on('close', (code, signal) => resolve(signal ? 128 + 2 : code ?? 0));
  });
}

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => (data += d));
    process.stdin.on('end', () => resolve(data));
  });
}

/**
 * Claude Code hooks. WorktreeCreate must print the worktree path as the last
 * line of stdout, so everything else goes to stderr.
 */
async function hook(kind, log) {
  let input = {};
  const raw = (await readStdin()).trim();
  if (raw) {
    try { input = JSON.parse(raw); } catch { throw new LaneError('hook: expected JSON on stdin'); }
  }
  const toErr = (...a) => console.error(...a);
  if (kind === 'claude-create') {
    if (!input.name) throw new LaneError('hook claude-create: input has no "name"');
    const res = await createLane(input.name, { cwd: input.cwd || process.cwd(), log, stdoutToStderr: true });
    printLane(res, toErr);
    console.log(fs.realpathSync(res.lane.path));
    return 0;
  }
  if (kind === 'claude-remove') {
    const p = input.worktree_path;
    if (!p) throw new LaneError('hook claude-remove: input has no "worktree_path"');
    const lane = laneForPath(loadRegistry(), p);
    if (!lane) {
      if (fs.existsSync(p)) removeWorktree(mainRepoRoot(p), p, true);
      return 0;
    }
    const done = await removeLane(lane, { force: true, worktree: true, log });
    // Only deletes the branch when it is fully merged; unmerged work is kept.
    const r = deleteBranch(lane.repo, lane.branch, false);
    if (r.code === 0) done.push(`deleted merged branch ${lane.branch}`);
    for (const d of done) toErr(`  ${d}`);
    return 0;
  }
  throw new LaneError('Usage: agentlanes hook claude-create|claude-remove');
}
