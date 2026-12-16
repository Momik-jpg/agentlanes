import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DEFAULTS, loadConfig } from './config.js';
import { deleteBranch, mainRepoRoot, pruneWorktrees, removeWorktree } from './git.js';
import { createLane, findLane, laneEnv, removeLane, retrySetup, syncLane } from './lane.js';
import { isPortFree } from './ports.js';
import { homeDir, laneForPath, lanesForRepo, loadRegistry, withRegistry } from './registry.js';
import { LaneError, color as C, hasCommand } from './util.js';
import { dropPostgres } from './db.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const HELP = `${C.bold('agentlanes')} ${VERSION} - one isolated dev environment per git worktree

${C.bold('Usage')}
  agentlanes new <name> [--base <ref>] [--branch <b>] [--run <cmd>] [--dry-run]
  agentlanes adopt [name]          set up the worktree you are in (made by Claude Code, Cursor, ...)
  agentlanes ls [--all] [--json]   list lanes (● = something listens on the lane's port)
  agentlanes info [name] [--json]  ports, databases and path of a lane
  agentlanes env [name] [--json]   print the lane's variables as shell exports
  agentlanes run [name] -- <cmd>   run a command with the lane's variables
  agentlanes open [name]           open the lane's app in the browser
  agentlanes sync [name]           re-copy .env files etc. from the main checkout
  agentlanes path <name>           print the lane's directory:  cd "$(agentlanes path foo)"
  agentlanes rm [names...] [--force] [--delete-branch] [--keep-db]
  agentlanes prune [--drop-db]     forget lanes whose directory is gone
  agentlanes init                  write an agentlanes.json with the defaults
  agentlanes demo [dir]            create a small demo repo to try agentlanes on
  agentlanes doctor                check git, node, psql, config and the registry
  agentlanes completion bash|zsh|fish   tab completion for your shell
  agentlanes hook claude-create    Claude Code WorktreeCreate hook (reads JSON on stdin)
  agentlanes hook claude-remove    Claude Code WorktreeRemove hook

Run \`agentlanes <command> --help\` for examples.

${C.bold('What a lane gets')}
  - its own git worktree and branch
  - a free block of ports; every localhost port in your .env files is moved into it
  - copies of untracked .env files, SQLite databases and files listed under "copy"
  - its own Postgres database (cloned) and Redis logical database
  - LANE_NAME, LANE_PORT, PORT, ... when started through \`agentlanes run\`

Docs: https://github.com/Momik-jpg/agentlanes`;

const VALUE_FLAGS = new Set(['base', 'branch', 'run', 'port', 'path']);

export function parseArgs(argv) {
  const out = { _: [], flags: {}, rest: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { out.rest = argv.slice(i + 1); break; }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) out.flags[k] = v;
      else if (VALUE_FLAGS.has(k)) {
        const next = argv[i + 1];
        if (next === undefined || next === '--' || next.startsWith('--')) throw new LaneError(`--${k} needs a value, e.g. --${k} main`);
        out.flags[k] = argv[++i];
      }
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
  if (!dryRun && lane.status !== 'ready') {
    print(`lane ${C.bold(lane.name)} is ${C.yellow(lane.status)}`);
    print(`  ${pad('path')}${rel(lane.path)}`);
    if (lane.status === 'setup-failed') print('  Run `agentlanes adopt --retry-setup` there to rerun all setup hooks.');
    return;
  }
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
    print(`  ${C.dim('next:')} ${C.cyan(`agentlanes run ${lane.name} -- <your dev command>`)}`);
    print(`  ${C.dim('done:')} ${C.cyan(`agentlanes rm ${lane.name}`)}`);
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
  if (cmd === 'help' && pos[0]) return console.log(commandHelp(pos[0]) || HELP);
  if (args.flags.help || cmd === 'help') return console.log((cmd && commandHelp(cmd)) || HELP);
  if (!cmd) return overview();

  if ('retry-setup' in args.flags && cmd !== 'adopt') throw new LaneError('Use `agentlanes adopt --retry-setup` inside the affected lane.');
  switch (cmd) {
    case 'adopt': {
      if ('retry-setup' in args.flags) {
        if (args.flags['retry-setup'] !== true || pos.length > 1 || Object.keys(args.flags).some((f) => !['retry-setup', 'quiet', 'json'].includes(f)) || args.rest) {
          throw new LaneError('Use --retry-setup alone or with --json or --quiet.');
        }
        const lane = await retrySetup(pos[0], { log, onConfigWarning: printConfigWarning, stdoutToStderr: !!(args.flags.json || args.flags.quiet) });
        if (args.flags.json) console.log(JSON.stringify(lane, null, 2));
        else if (!args.flags.quiet) printLane({ lane });
        return 0;
      }
      const existing = laneForPath(loadRegistry(), process.cwd());
      if (existing?.status === 'setup-failed') {
        throw new LaneError('Lane setup-failed. Fix the problem, then run `agentlanes adopt --retry-setup` to rerun all setup hooks.');
      }
      if (existing && existing.status !== 'ready') throw new LaneError(`Lane is ${existing.status}. See \`agentlanes ls\`.`);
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
        onConfigWarning: printConfigWarning,
        adopt: cmd === 'adopt',
        base: args.flags.base,
        branch: args.flags.branch,
        dryRun: !!args.flags['dry-run'],
        noSetup: !!args.flags['no-setup'],
        stdoutToStderr: !!args.flags.json,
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
      if (args.flags.names) return lanes.forEach((l) => console.log(l.name));
      if (!lanes.length) return console.log('No lanes yet. Create one with: agentlanes new <name>');
      const running = await Promise.all(lanes.map((l) => (l.port && fs.existsSync(l.path) ? isPortFree(l.port).then((f) => !f) : false)));
      if (args.flags.json) return console.log(JSON.stringify(lanes.map((l, i) => ({ ...l, running: running[i] })), null, 2));
      const rows = [['', 'NAME', 'PORTS', 'BRANCH', 'DATA', 'PATH'].map(C.dim)];
      for (const [i, l] of lanes.entries()) {
        const gone = !fs.existsSync(l.path);
        const data = [...(l.databases || []).map((d) => d.db), ...(l.redisDb !== undefined ? [`redis/${l.redisDb}`] : []), ...((l.files && l.files.sqlite) || []).map((f) => `sqlite:${path.basename(f)}`)].join(' ') || '-';
        const status = l.status !== 'ready' ? C.red(` [${l.status}]`) : gone ? C.red(' [missing]') : '';
        rows.push([running[i] ? C.green('●') : C.dim('○'), C.bold(l.name) + status, l.ports ? `${l.ports[0]}-${l.ports[l.ports.length - 1]}` : '-', l.branch || '-', data, rel(l.path)]);
      }
      return console.log(table(rows));
    }
    case 'info': {
      const lane = findLane(pos[0]);
      if (args.flags.json) return console.log(JSON.stringify({ ...lane, env: lane.ports ? laneEnv(lane, loadConfig(lane.repo)) : undefined }, null, 2));
      printLane({ lane, dryRun: false });
      return 0;
    }
    case 'env': {
      const lane = findLane(pos[0]);
      const env = laneEnv(lane, loadConfig(lane.repo));
      if (args.flags.json) return console.log(JSON.stringify(env, null, 2));
      for (const [k, v] of Object.entries(env)) console.log(args.flags.fish ? `set -gx ${k} ${shellQuote(v)}` : `export ${k}=${shellQuote(v)}`);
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
      // Resolve every name first, so a typo in the third name removes nothing.
      const lanes = (pos.length ? pos : [undefined]).map((n) => findLane(n));
      let failed = 0;
      for (const lane of lanes) {
        let done;
        try {
          done = await removeLane(lane, {
            force: !!args.flags.force,
            keepDb: !!args.flags['keep-db'],
            deleteBranch: !!args.flags['delete-branch'],
            worktree: !!args.flags.worktree,
            log,
          });
        } catch (e) {
          if (lanes.length === 1 || !(e instanceof LaneError)) throw e;
          console.error(C.red(`✘ ${lane.name}: ${e.message}`));
          failed++;
          continue;
        }
        console.log(`${C.green('✔')} removed lane ${C.bold(lane.name)}`);
        for (const d of done) console.log(`  ${C.dim(d.replace(lane.path, rel(lane.path)))}`);
        if (!args.flags['delete-branch'] && !lane.adopted) console.log(`  ${C.dim(`kept branch ${lane.branch} (use --delete-branch to delete it)`)}`);
      }
      return failed ? 1 : 0;
    }
    case 'sync': {
      const lane = findLane(pos[0]);
      warnConfig(lane.repo);
      const res = await syncLane(lane, { dryRun: !!args.flags['dry-run'], log });
      if (args.flags.json) return console.log(JSON.stringify(res.report, null, 2));
      const { report } = res;
      const head = res.dryRun ? `${C.yellow('dry run')} - nothing was changed. Lane ${C.bold(lane.name)} would get:` : `${C.green('✔')} synced lane ${C.bold(lane.name)}`;
      console.log(head);
      if (!report.updated.length && !report.copied.length && !report.databases.length) {
        console.log(`  ${C.dim('already up to date')}`);
        return 0;
      }
      for (const f of report.updated) console.log(`  ${C.dim('updated'.padEnd(10))}${f}`);
      for (const r of res.envResults) for (const c of r.changes) console.log(`  ${''.padEnd(10)}${C.dim(`${r.file}: ${c.key}=`)}${c.to}`);
      for (const f of report.backups) console.log(`  ${C.dim('backup'.padEnd(10))}${f} ${C.dim('(your edits were saved here)')}`);
      for (const f of report.copied) console.log(`  ${C.dim('copied'.padEnd(10))}${f}`);
      for (const d of report.databases) console.log(`  ${C.dim('database'.padEnd(10))}${d}`);
      return 0;
    }
    case 'open': {
      const lane = findLane(pos[0]);
      const port = args.flags.port ? lane.namedPorts?.[args.flags.port] ?? lane.portMap?.[args.flags.port] : lane.port;
      if (!port) throw new LaneError(`Lane ${lane.name} has no port called "${args.flags.port}". Known: ${Object.keys(lane.namedPorts || {}).concat(Object.keys(lane.portMap || {})).join(', ') || 'none'}.`);
      const url = `http://localhost:${port}${args.flags.path ? '/' + String(args.flags.path).replace(/^\//, '') : ''}`;
      console.log(url);
      if (args.flags.print) return 0;
      const opener = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
      if (process.platform !== 'win32' && !hasCommand(opener[0])) return 0;
      spawn(opener[0], opener[1], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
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
        if (fs.existsSync(l.repo)) pruneWorktrees(l.repo);
        if (!args.flags['drop-db']) continue;
        for (const d of l.databases || []) {
          try {
            console.log(`  postgres ${d.db}: ${dropPostgres(d)}`);
          } catch (e) {
            console.log(`  postgres ${d.db}: ${C.red('NOT dropped')} ${C.dim(e.message.split('\n').pop())}`);
          }
        }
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
    case 'demo':
      return demo(pos[0]);
    case 'completion':
      return completion(pos[0]);
    case 'doctor':
      return doctor();
    default: {
      const guess = suggest(cmd);
      throw new LaneError(`Unknown command "${cmd}".${guess ? ` Did you mean \`agentlanes ${guess}\`?` : ''} Run \`agentlanes --help\`.`);
    }
  }
}

function printConfigWarning(warning) {
  process.stderr.write(C.yellow(`  ! ${warning}\n`));
}

function warnConfig(repo) {
  try {
    for (const warning of loadConfig(repo).warnings) printConfigWarning(warning);
  } catch { /* syncLane reports configuration errors. */ }
}

function shellQuote(v) {
  return /^[\w@%+=:,./-]+$/.test(v) ? v : `'${String(v).replace(/'/g, `'\\''`)}'`;
}

function exec(lane, command, { shell }) {
  const env = { ...process.env, ...laneEnv(lane, loadConfig(lane.repo)) };
  let here = process.cwd();
  try { here = fs.realpathSync(here); } catch {}
  const cwd = here === lane.path || here.startsWith(lane.path + path.sep) ? here : lane.path;
  if (!fs.existsSync(lane.path)) throw new LaneError(`${lane.path} does not exist. Run \`agentlanes prune\`.`);
  return new Promise((resolve) => {
    const child = shell
      ? spawn(command, { cwd, env, stdio: 'inherit', shell: true })
      : spawn(command[0], command.slice(1), { cwd, env, stdio: 'inherit', shell: process.platform === 'win32' });
    // The terminal already sends Ctrl-C to the child; forward signals sent to agentlanes alone.
    const forward = (s) => () => { if (child.exitCode === null) child.kill(s); };
    const handlers = ['SIGINT', 'SIGTERM', 'SIGHUP'].map((s) => [s, forward(s)]);
    for (const [s, h] of handlers) process.on(s, h);
    const done = (code) => {
      for (const [s, h] of handlers) process.off(s, h);
      resolve(code);
    };
    child.on('error', (e) => {
      console.error(C.red(`agentlanes: ${e.code === 'ENOENT' ? `command not found: ${shell ? command : command[0]}` : e.message}`));
      done(127);
    });
    child.on('close', (code, signal) => done(signal ? 128 + (os.constants.signals[signal] || 1) : code ?? 0));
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

const COMMANDS = ['new', 'adopt', 'ls', 'info', 'env', 'run', 'open', 'sync', 'path', 'rm', 'prune', 'init', 'demo', 'doctor', 'completion', 'hook', 'help'];

function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

function suggest(cmd) {
  const best = COMMANDS.map((c) => [c, distance(cmd, c)]).sort((x, y) => x[1] - y[1])[0];
  return best[1] <= 2 ? best[0] : null;
}

/** `agentlanes` with no arguments: show this repo's lanes, or how to start. */
async function overview() {
  let repo = null;
  try { repo = mainRepoRoot(); } catch {}
  if (!repo) {
    console.log(`${C.bold('agentlanes')} ${VERSION} - one isolated dev environment per git worktree\n`);
    console.log(`You are not inside a git repository. Try:\n`);
    console.log(`  ${C.cyan('agentlanes demo')}      ${C.dim('create a small demo repo to play with')}`);
    console.log(`  ${C.cyan('agentlanes --help')}    ${C.dim('all commands')}`);
    return 0;
  }
  const lanes = lanesForRepo(loadRegistry(), repo);
  console.log(`${C.bold('agentlanes')} ${C.dim(`in ${repo}`)}\n`);
  if (lanes.length) {
    await main(['ls']);
  } else {
    console.log(`No lanes yet. Start with:\n`);
    console.log(`  ${C.cyan('agentlanes new my-feature --dry-run')}   ${C.dim('see what it would do')}`);
    console.log(`  ${C.cyan('agentlanes new my-feature')}             ${C.dim('create it')}`);
  }
  console.log(`\n${C.dim('All commands: agentlanes --help')}`);
  return 0;
}

async function demo(target = 'agentlanes-demo') {
  const dir = path.resolve(target);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) throw new LaneError(`${rel(dir)} already exists and is not empty.`);
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 5)) {
    throw new LaneError(`The demo app needs Node 22.5+ (for node:sqlite); you have ${process.versions.node}. agentlanes itself works on Node 18+.`);
  }
  const src = new URL('../examples/shop/', import.meta.url);
  fs.mkdirSync(dir, { recursive: true });
  for (const f of fs.readdirSync(src)) {
    fs.copyFileSync(new URL(f, src), path.join(dir, f === 'gitignore' ? '.gitignore' : f));
  }
  fs.copyFileSync(path.join(dir, '.env.example'), path.join(dir, '.env'));
  const git = (...a) => {
    const r = spawnSync('git', ['-c', 'user.name=agentlanes demo', '-c', 'user.email=demo@agentlanes.invalid', ...a], { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new LaneError(`git ${a[0]} failed: ${r.stderr}`);
  };
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-q', '-m', 'demo shop');
  const seed = spawnSync(process.execPath, ['--no-warnings', 'seed.js'], { cwd: dir, encoding: 'utf8' });
  if (seed.status !== 0) throw new LaneError(`seeding the demo database failed: ${seed.stderr}`);
  const r = rel(dir);
  console.log(`${C.green('✔')} demo repo ready in ${C.bold(r)} ${C.dim('(web on :3000, api on :3001, SQLite database)')}\n`);
  console.log(`  ${C.cyan(`cd ${r}`)}`);
  console.log(`  ${C.cyan('agentlanes new feat-a')}                  ${C.dim('# own worktree, ports, .env and database')}`);
  console.log(`  ${C.cyan('agentlanes run feat-a -- npm start')}     ${C.dim('# runs on :4100 while main keeps :3000')}`);
  return 0;
}

function doctor() {
  const rows = [];
  const check = (name, ok, detail) => rows.push(`  ${ok ? C.green('✔') : C.yellow('!')} ${name.padEnd(10)} ${C.dim(detail)}`);
  const v = spawnSync('git', ['--version'], { encoding: 'utf8' });
  const gv = (v.stdout.match(/(\d+)\.(\d+)/) || []).slice(1).map(Number);
  check('git', v.status === 0 && (gv[0] > 2 || (gv[0] === 2 && gv[1] >= 31)), v.status === 0 ? `${v.stdout.trim()} (2.31+ needed)` : 'not found');
  check('node', Number(process.versions.node.split('.')[0]) >= 18, `v${process.versions.node}`);
  const psql = spawnSync('psql', ['--version'], { encoding: 'utf8' });
  check('psql', psql.status === 0, psql.status === 0 ? psql.stdout.trim() : 'not found - only needed for Postgres cloning');
  let repo = null;
  try { repo = mainRepoRoot(); } catch {}
  check('repo', !!repo, repo || 'not inside a git repository');
  if (repo) {
    try {
      const cfg = loadConfig(repo);
      check('config', !cfg.warnings.length, cfg.source || 'none (defaults)');
      for (const w of cfg.warnings) rows.push(`             ${C.yellow(w)}`);
    } catch (e) {
      check('config', false, e.message);
    }
  }
  const reg = loadRegistry();
  const missing = reg.lanes.filter((l) => !fs.existsSync(l.path)).length;
  const broken = reg.lanes.filter((l) => l.status && l.status !== 'ready').length;
  const notes = [missing && `${missing} missing - run \`agentlanes prune\``, broken && `${broken} unfinished - check \`agentlanes ls\``].filter(Boolean);
  check('registry', !notes.length, `${reg.lanes.length} lane(s)${notes.length ? ', ' + notes.join(', ') : ''}  ${C.dim(homeDir())}`);
  console.log(rows.join('\n'));
  return 0;
}

const CMD_HELP = {
  new: ['agentlanes new <name> [options]', 'Create a lane: worktree, branch, ports, .env files and database.', [
    ['--base <ref>', 'start the branch from <ref> instead of HEAD'],
    ['--branch <b>', 'branch name (default: the lane name)'],
    ['--run <cmd>', 'run a command in the new lane, e.g. an agent'],
    ['--dry-run', 'show what would happen, change nothing'],
    ['--no-setup', 'skip the "setup" commands from agentlanes.json'],
    ['--json', 'print the lane as JSON'],
  ], ['agentlanes new feat-login --dry-run', 'agentlanes new feat-login', 'agentlanes new fix-cart --base main --run "claude"']],
  adopt: ['agentlanes adopt [name]', 'Set up the worktree you are standing in (made by Cursor, Codex, Conductor, ...). Safe to run twice.', [
    ['--quiet', 'print nothing if the lane already exists'],
    ['--retry-setup', 'rerun all current setup commands in a setup-failed lane without recopying files'],
  ], ['cd .cursor/worktrees/abc && agentlanes adopt']],
  ls: ['agentlanes ls [options]', 'List the lanes of this repository.', [['--all', 'lanes of every repository'], ['--json', 'machine readable']], ['agentlanes ls', 'agentlanes ls --all']],
  info: ['agentlanes info [name] [--json]', 'Show ports, databases and path of a lane (default: the one you are in).', [], ['agentlanes info', 'agentlanes info feat-login --json']],
  env: ['agentlanes env [name] [options]', 'Print the lane variables as shell exports.', [['--json', 'as a JSON object'], ['--fish', 'fish syntax (set -gx)']], ['eval "$(agentlanes env feat-login)"', 'agentlanes env --fish | source']],
  run: ['agentlanes run [name] -- <command>', 'Run a command with LANE_NAME, LANE_PORT, PORT, ... set.', [], ['agentlanes run -- npm run dev', 'agentlanes run feat-login -- pytest']],
  open: ['agentlanes open [name] [options]', 'Open http://localhost:<lane port> in your browser.', [
    ['--port <name>', 'open a named port from "ports" (or an original port, e.g. 3001)'],
    ['--path <p>', 'open a page, e.g. --path /admin'],
    ['--print', 'only print the URL'],
  ], ['agentlanes open', 'agentlanes open feat-login --path /admin', 'agentlanes open --port vite']],
  sync: ['agentlanes sync [name] [options]', 'Re-copy .env files, SQLite and "copy" files from the main checkout. The lane keeps its ports and databases. A lane .env you edited is saved as <file>.bak first.', [
    ['--dry-run', 'show what would change'],
    ['--json', 'machine readable report'],
  ], ['agentlanes sync --dry-run', 'agentlanes sync feat-login']],
  path: ['agentlanes path <name>', 'Print the folder of a lane.', [], ['cd "$(agentlanes path feat-login)"']],
  rm: ['agentlanes rm [names...] [options]', 'Remove one or more lanes: worktree, lane database and port block.', [
    ['--force', 'also when the worktree has uncommitted changes'],
    ['--delete-branch', 'delete the branch too'],
    ['--keep-db', 'keep the lane database'],
    ['--worktree', 'also delete an adopted worktree'],
  ], ['agentlanes rm feat-login', 'agentlanes rm fix-cart feat-login --delete-branch']],
  prune: ['agentlanes prune [--drop-db]', 'Forget lanes whose folder was deleted by hand.', [['--drop-db', 'also drop their Postgres databases']], ['agentlanes prune']],
  init: ['agentlanes init', 'Write agentlanes.json with the default settings to the repository root.', [], ['agentlanes init']],
  demo: ['agentlanes demo [dir]', 'Create a small demo app (web + api + SQLite) as a git repo to try agentlanes on.', [], ['agentlanes demo && cd agentlanes-demo']],
  doctor: ['agentlanes doctor', 'Check git, node, psql, config and the lane registry.', [], ['agentlanes doctor']],
  completion: ['agentlanes completion <bash|zsh|fish>', 'Print a tab completion script for your shell.', [], [
    'agentlanes completion bash >> ~/.bashrc', 'agentlanes completion zsh >> ~/.zshrc', 'agentlanes completion fish > ~/.config/fish/completions/agentlanes.fish']],
  hook: ['agentlanes hook <claude-create|claude-remove>', 'Claude Code WorktreeCreate / WorktreeRemove hooks. They read JSON on stdin.', [], ['see README: "Use it with your agent"']],
};
CMD_HELP.list = CMD_HELP.ls; CMD_HELP.create = CMD_HELP.new; CMD_HELP.remove = CMD_HELP.rm; CMD_HELP.exec = CMD_HELP.run;

function commandHelp(cmd) {
  const h = CMD_HELP[cmd];
  if (!h) return null;
  const [usage, about, opts, examples] = h;
  const lines = [`${C.bold('Usage')}  ${usage}`, '', about];
  if (opts.length) {
    lines.push('', C.bold('Options'));
    for (const [o, d] of opts) lines.push(`  ${o.padEnd(16)} ${C.dim(d)}`);
  }
  lines.push('', C.bold('Examples'));
  for (const e of examples) lines.push(`  ${C.cyan(e)}`);
  return lines.join('\n');
}

function completion(shell) {
  const cmds = COMMANDS.filter((c) => c !== 'help').join(' ');
  const laneCmds = 'info env run open sync path rm';
  const scripts = {
    bash: `# agentlanes bash completion
_agentlanes() {
  local cur=\${COMP_WORDS[COMP_CWORD]}
  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "${cmds}" -- "$cur") )
  elif [[ " ${laneCmds} " == *" \${COMP_WORDS[1]} "* ]] && [ "$COMP_CWORD" -eq 2 ]; then
    COMPREPLY=( $(compgen -W "$(agentlanes ls --names 2>/dev/null)" -- "$cur") )
  fi
}
complete -F _agentlanes agentlanes lanes`,
    zsh: `# agentlanes zsh completion
_agentlanes() {
  if (( CURRENT == 2 )); then
    compadd ${cmds}
  elif (( CURRENT == 3 )) && [[ " ${laneCmds} " == *" $words[2] "* ]]; then
    compadd $(agentlanes ls --names 2>/dev/null)
  fi
}
compdef _agentlanes agentlanes lanes`,
    fish: `# agentlanes fish completion
complete -c agentlanes -f
complete -c agentlanes -n "__fish_use_subcommand" -a "${cmds}"
complete -c agentlanes -n "__fish_seen_subcommand_from ${laneCmds}" -a "(agentlanes ls --names 2>/dev/null)"`,
  };
  if (!scripts[shell]) throw new LaneError('Usage: agentlanes completion <bash|zsh|fish>');
  console.log(scripts[shell]);
  return 0;
}
