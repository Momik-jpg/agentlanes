// End-to-end: real git repo, real worktrees, real CLI process.
// Set AGENTLANES_TEST_PG=postgres://user:pass@localhost:5432 to also test Postgres cloning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BIN = path.resolve('bin/agentlanes.js');
const PG = process.env.AGENTLANES_TEST_PG;

function setup() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentlanes-')));
  const repo = path.join(root, 'app');
  fs.mkdirSync(path.join(repo, 'api'), { recursive: true });
  const git = (...a) => execFileSync('git', a, { cwd: repo, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, '.gitignore'), '.env\n.env.local\n*.db\n');
  fs.writeFileSync(path.join(repo, 'agentlanes.json'), JSON.stringify({ portBase: 47200, portsPerLane: 4, setup: ['echo "$LANE_NAME:$PORT" > setup.txt'] }));
  fs.writeFileSync(path.join(repo, 'README.md'), 'x');
  git('add', '-A');
  git('commit', '-qm', 'init');
  const dbUrl = PG ? `${PG.replace(/\/$/, '')}/agentlanes_test` : 'postgres://localhost:5432/none';
  fs.writeFileSync(path.join(repo, '.env'), `PORT=3000\nAPI_URL=http://localhost:3001\nDATABASE_URL=${dbUrl}\n`);
  fs.writeFileSync(path.join(repo, 'api', '.env.local'), 'API_PORT=3001\n');
  fs.writeFileSync(path.join(repo, 'dev.db'), 'sqlite-bytes');
  return { root, repo };
}

function cli(cwd, home, args, input) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd, input, encoding: 'utf8', env: { ...process.env, AGENTLANES_HOME: home, NO_COLOR: '1' },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('new emits configuration warnings once and resolves the main checkout once', (t) => {
  const { root, repo } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const trace = path.join(root, 'git-trace.jsonl');
  fs.writeFileSync(path.join(repo, 'agentlanes.json'), JSON.stringify({
    portBase: 47520, portsPerLane: 4, database: 'none', portbase: 47520,
  }));
  const result = spawnSync(process.execPath, [BIN, 'new', 'trace-lane', '--json'], {
    cwd: repo, encoding: 'utf8',
    env: { ...process.env, AGENTLANES_HOME: path.join(root, 'home'), NO_COLOR: '1', GIT_TRACE2_EVENT: trace },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((result.stderr.match(/unknown key "portbase"/g) || []).length, 1);
  assert.equal(JSON.parse(result.stdout).name, 'trace-lane');
  const starts = fs.readFileSync(trace, 'utf8').trim().split(/\r?\n/).map(JSON.parse)
    .filter((event) => event.event === 'start');
  assert.equal(starts.filter((event) => event.argv?.includes('--git-common-dir')).length, 1);
});

test('new, ls, run, rm', async () => {
  const { root, repo } = setup();
  const home = path.join(root, 'home');
  if (PG) {
    spawnSync('psql', [`${PG.replace(/\/$/, '')}/postgres`, '-c', 'DROP DATABASE IF EXISTS agentlanes_test']);
    spawnSync('psql', [`${PG.replace(/\/$/, '')}/postgres`, '-c', 'CREATE DATABASE agentlanes_test']);
  } else {
    fs.writeFileSync(path.join(repo, 'agentlanes.json'), JSON.stringify({ portBase: 47200, portsPerLane: 4, database: 'none', setup: ['echo "$LANE_NAME:$PORT" > setup.txt'] }));
  }

  const dry = cli(repo, home, ['new', 'feat/a', '--dry-run']);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /dry run/);
  assert.ok(!fs.existsSync(path.join(root, 'app.lanes')));

  const a = cli(repo, home, ['new', 'feat/a']);
  assert.equal(a.code, 0, a.err);
  const laneDir = path.join(root, 'app.lanes', 'feat-a');
  // A port block may be skipped when something else on the machine uses it, so read the real one.
  const pa = JSON.parse(cli(repo, home, ['info', 'feat/a', '--json']).out).ports[0];
  const env = fs.readFileSync(path.join(laneDir, '.env'), 'utf8');
  assert.match(env, new RegExp(`^PORT=${pa}$`, 'm'));
  assert.match(env, new RegExp(`^API_URL=http://localhost:${pa + 1}$`, 'm'));
  assert.equal(fs.readFileSync(path.join(laneDir, 'api', '.env.local'), 'utf8'), `API_PORT=${pa + 1}\n`);
  assert.equal(fs.readFileSync(path.join(laneDir, 'dev.db'), 'utf8'), 'sqlite-bytes');
  assert.equal(fs.readFileSync(path.join(laneDir, 'setup.txt'), 'utf8').trim(), `feat/a:${pa}`);
  if (PG) assert.match(env, /agentlanes_test_lane_feat_a/);

  const b = cli(repo, home, ['new', 'b']);
  assert.equal(b.code, 0, b.err);
  const pb = JSON.parse(cli(repo, home, ['info', 'b', '--json']).out).ports[0];
  assert.ok(pb > pa);
  assert.match(fs.readFileSync(path.join(root, 'app.lanes', 'b', '.env'), 'utf8'), new RegExp(`^PORT=${pb}$`, 'm'));

  const dup = cli(repo, home, ['new', 'b']);
  assert.equal(dup.code, 1);
  assert.match(dup.err, /already exists/);

  const ls = cli(repo, home, ['ls']);
  assert.match(ls.out, new RegExp(`feat/a\\s+${pa}-${pa + 3}`));
  assert.match(ls.out, new RegExp(`b\\s+${pb}-${pb + 3}`));

  const run = cli(laneDir, home, ['run', '--', process.execPath, '-e', 'console.log(process.env.PORT, process.env.LANE_NAME)']);
  assert.equal(run.out.trim(), `${pa} feat/a`);

  assert.equal(cli(repo, home, ['path', 'b']).out.trim(), path.join(root, 'app.lanes', 'b'));

  const dirty = cli(repo, home, ['rm', 'feat/a']);
  assert.equal(dirty.code, 1);
  assert.match(dirty.err, /uncommitted changes/);

  for (const name of ['feat/a', 'b']) {
    const rm = cli(repo, home, ['rm', name, '--delete-branch', '--force']);
    assert.equal(rm.code, 0, rm.err);
  }
  assert.ok(!fs.existsSync(laneDir));
  assert.match(cli(repo, home, ['ls']).out, /No lanes yet/);
  if (PG) {
    const left = spawnSync('psql', ['-tA', `${PG.replace(/\/$/, '')}/postgres`, '-c', "select count(*) from pg_database where datname like 'agentlanes_test_lane%'"], { encoding: 'utf8' });
    assert.equal(left.stdout.trim(), '0');
  }
});

test('Claude Code WorktreeCreate / WorktreeRemove hooks', () => {
  const { root, repo } = setup();
  const home = path.join(root, 'home');
  fs.writeFileSync(path.join(repo, 'agentlanes.json'), JSON.stringify({ portBase: 47300, database: 'none' }));
  const create = cli(repo, home, ['hook', 'claude-create'], JSON.stringify({ name: 'bold-oak-a3f2', cwd: repo, hook_event_name: 'WorktreeCreate' }));
  assert.equal(create.code, 0, create.err);
  const wt = create.out.trim().split('\n').pop();
  assert.equal(wt, path.join(root, 'app.lanes', 'bold-oak-a3f2'));
  assert.match(fs.readFileSync(path.join(wt, '.env'), 'utf8'), /^PORT=473\d0$/m);

  const again = cli(wt, home, ['adopt', '--quiet']);
  assert.equal(again.code, 0, 'adopt is idempotent');

  const remove = cli(repo, home, ['hook', 'claude-remove'], JSON.stringify({ worktree_path: wt }));
  assert.equal(remove.code, 0, remove.err);
  assert.ok(!fs.existsSync(wt));
});

test('adopt an existing worktree', () => {
  const { root, repo } = setup();
  const home = path.join(root, 'home');
  fs.writeFileSync(path.join(repo, 'agentlanes.json'), JSON.stringify({ portBase: 47400, database: 'none' }));
  const wt = path.join(repo, '.claude', 'worktrees', 'x');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'x', wt], { cwd: repo });
  const r = cli(wt, home, ['adopt']);
  assert.equal(r.code, 0, r.err);
  assert.match(fs.readFileSync(path.join(wt, '.env'), 'utf8'), /^PORT=474\d0$/m);
  const rm = cli(wt, home, ['rm']);
  assert.equal(rm.code, 0, rm.err);
  assert.ok(fs.existsSync(wt), 'adopted worktrees are not deleted by default');
});

test('demo creates a runnable repo, unknown commands get a suggestion', { skip: Number(process.versions.node.split('.')[0]) < 23 && !(process.versions.node.startsWith('22.') && Number(process.versions.node.split('.')[1]) >= 5) }, () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentlanes-demo-')));
  const home = path.join(root, 'home');
  const r = cli(root, home, ['demo', 'shop']);
  assert.equal(r.code, 0, r.err);
  const shop = path.join(root, 'shop');
  for (const f of ['.gitignore', '.env', 'server.js', 'data/shop.db']) assert.ok(fs.existsSync(path.join(shop, f)), f);
  const lane = cli(shop, home, ['new', 'a']);
  assert.equal(lane.code, 0, lane.err);
  assert.ok(fs.existsSync(path.join(root, 'shop.lanes', 'a', 'data', 'shop.db')));
  const typo = cli(shop, home, ['nwe']);
  assert.match(typo.err, /Did you mean `agentlanes new`/);
  assert.match(cli(shop, home, []).out, /\ba\b.*4\d{3}-4\d{3}/);
});

test('per-command help and shell completion', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agentlanes-help-')));
  const home = path.join(root, 'home');
  assert.match(cli(root, home, ['new', '--help']).out, /--dry-run/);
  assert.match(cli(root, home, ['help', 'rm']).out, /--delete-branch/);
  for (const sh of ['bash', 'zsh', 'fish']) assert.match(cli(root, home, ['completion', sh]).out, /agentlanes/);
  const bash = cli(root, home, ['completion', 'bash']).out;
  assert.equal(spawnSync('bash', ['-n'], { input: bash }).status, 0);
});

test('a failed `new` leaves no worktree, branch or registry entry behind', () => {
  const { root, repo } = setup();
  const home = path.join(root, 'home');
  // Nothing listens on port 1, so creating the lane database fails after the worktree exists.
  fs.writeFileSync(path.join(repo, '.env'), 'PORT=3000\nDATABASE_URL=postgres://localhost:1/app\n');
  fs.writeFileSync(path.join(repo, 'agentlanes.json'), JSON.stringify({ portBase: 47500, portsPerLane: 4 }));
  const r = cli(repo, home, ['new', 'broken']);
  assert.equal(r.code, 1);
  assert.ok(!fs.existsSync(path.join(root, 'app.lanes', 'broken')), 'worktree removed');
  assert.equal(spawnSync('git', ['branch', '--list', 'broken'], { cwd: repo, encoding: 'utf8' }).stdout.trim(), '', 'branch removed');
  assert.match(cli(repo, home, ['ls']).out, /No lanes yet/);
  // ... so a second attempt with the problem fixed just works.
  fs.writeFileSync(path.join(repo, 'agentlanes.json'), JSON.stringify({ portBase: 47500, portsPerLane: 4, database: 'none' }));
  assert.equal(cli(repo, home, ['new', 'broken']).code, 0);
});

test('sync re-copies .env files, keeps the ports and backs up local edits', () => {
  const { root, repo } = setup();
  const home = path.join(root, 'home');
  fs.writeFileSync(path.join(repo, 'agentlanes.json'), JSON.stringify({ portBase: 47600, portsPerLane: 4, database: 'none' }));
  assert.equal(cli(repo, home, ['new', 's']).code, 0);
  const lane = path.join(root, 'app.lanes', 's');
  const p = JSON.parse(cli(repo, home, ['info', 's', '--json']).out).ports[0];
  assert.match(cli(lane, home, ['sync']).out, /already up to date/);

  fs.appendFileSync(path.join(repo, '.env'), 'STRIPE_KEY=sk_test\nWORKER_URL=http://localhost:3005\n');
  const dry = cli(lane, home, ['sync', '--dry-run']);
  assert.match(dry.out, /dry run/);
  assert.doesNotMatch(fs.readFileSync(path.join(lane, '.env'), 'utf8'), /STRIPE_KEY/);

  const s1 = cli(lane, home, ['sync']);
  assert.equal(s1.code, 0, s1.err);
  const env = fs.readFileSync(path.join(lane, '.env'), 'utf8');
  assert.match(env, new RegExp(`^PORT=${p}$`, 'm'), 'existing ports stay');
  assert.match(env, new RegExp(`^API_URL=http://localhost:${p + 1}$`, 'm'));
  assert.match(env, new RegExp(`^WORKER_URL=http://localhost:${p + 2}$`, 'm'), 'new port gets a free slot');
  assert.match(env, /^STRIPE_KEY=sk_test$/m);
  assert.ok(!fs.existsSync(path.join(lane, '.env.bak')), 'no backup when the lane file was untouched');

  fs.appendFileSync(path.join(lane, '.env'), 'MY_LOCAL=1\n');
  fs.appendFileSync(path.join(repo, '.env'), 'NEW=2\n');
  const s2 = cli(lane, home, ['sync']);
  assert.match(s2.out, /backup\s+\.env\.bak/);
  assert.match(fs.readFileSync(path.join(lane, '.env.bak'), 'utf8'), /MY_LOCAL=1/);
  assert.match(fs.readFileSync(path.join(lane, '.env'), 'utf8'), /^NEW=2$/m);
});

test('rm takes several lanes; env --json, open --print and flag errors', () => {
  const { root, repo } = setup();
  const home = path.join(root, 'home');
  fs.writeFileSync(path.join(repo, 'agentlanes.json'), JSON.stringify({ portBase: 47700, portsPerLane: 4, database: 'none', ports: { web: 3000 } }));
  for (const n of ['x', 'y', 'z']) assert.equal(cli(repo, home, ['new', n]).code, 0);
  const info = JSON.parse(cli(repo, home, ['info', 'x', '--json']).out);
  const env = JSON.parse(cli(repo, home, ['env', 'x', '--json']).out);
  assert.equal(env.PORT, String(info.port));
  assert.equal(env.LANE_PORT_WEB, String(info.port));
  assert.match(cli(repo, home, ['env', 'x', '--fish']).out, /^set -gx LANE_NAME x$/m);
  assert.equal(cli(repo, home, ['open', 'x', '--print', '--path', 'admin']).out.trim(), `http://localhost:${info.port}/admin`);
  assert.equal(cli(repo, home, ['open', 'x', '--print', '--port', '3001']).out.trim(), `http://localhost:${info.portMap[3001]}`);
  assert.match(cli(repo, home, ['new', 'q', '--base']).err, /--base needs a value/);

  const typo = cli(repo, home, ['rm', 'x', 'nope']);
  assert.equal(typo.code, 1);
  assert.match(typo.err, /No lane named "nope"/);
  assert.ok(fs.existsSync(path.join(root, 'app.lanes', 'x')), 'a typo removes nothing');

  const rm = cli(repo, home, ['rm', 'x', 'y', 'z', '--force']);
  assert.equal(rm.code, 0, rm.err);
  assert.equal((rm.out.match(/removed lane/g) || []).length, 3);
  assert.match(cli(repo, home, ['ls']).out, /No lanes yet/);
});

test('ls marks lanes whose port is in use', async () => {
  const { root, repo } = setup();
  const home = path.join(root, 'home');
  fs.writeFileSync(path.join(repo, 'agentlanes.json'), JSON.stringify({ portBase: 47800, portsPerLane: 4, database: 'none' }));
  assert.equal(cli(repo, home, ['new', 'up']).code, 0);
  const port = JSON.parse(cli(repo, home, ['info', 'up', '--json']).out).port;
  const net = await import('node:net');
  const srv = net.createServer().listen(port, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  try {
    const out = await new Promise((resolve) => {
      const child = spawn(process.execPath, [BIN, 'ls', '--json'], { cwd: repo, env: { ...process.env, AGENTLANES_HOME: home } });
      let o = '';
      child.stdout.on('data', (d) => (o += d));
      child.on('close', () => resolve(o));
    });
    assert.equal(JSON.parse(out)[0].running, true);
  } finally {
    srv.close();
  }
  assert.equal(JSON.parse(cli(repo, home, ['ls', '--json']).out)[0].running, false);
});

test('two repos with the same database and lane name get separate lane databases', { skip: !PG }, () => {
  const admin = `${PG.replace(/\/$/, '')}/postgres`;
  spawnSync('psql', [admin, '-c', 'DROP DATABASE IF EXISTS agentlanes_shared']);
  spawnSync('psql', [admin, '-c', 'CREATE DATABASE agentlanes_shared']);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agentlanes-home-'));
  const dbs = [];
  const repos = [0, 1].map((i) => {
    const { repo } = setup();
    fs.writeFileSync(path.join(repo, '.env'), `PORT=3000\nDATABASE_URL=${PG.replace(/\/$/, '')}/agentlanes_shared\n`);
    fs.writeFileSync(path.join(repo, 'agentlanes.json'), JSON.stringify({ portBase: 47900, portsPerLane: 4 }));
    const r = cli(repo, home, ['new', 'feat']);
    assert.equal(r.code, 0, r.err);
    dbs.push(JSON.parse(cli(repo, home, ['info', 'feat', '--json']).out).databases[0].db);
    return repo;
  });
  assert.equal(dbs[0], 'agentlanes_shared_lane_feat');
  assert.match(dbs[1], /^agentlanes_shared_lane_feat_\d+$/);
  assert.equal(cli(repos[0], home, ['rm', 'feat', '--force']).code, 0);
  const left = spawnSync('psql', ['-tA', admin, '-c', `select count(*) from pg_database where datname = '${dbs[1]}'`], { encoding: 'utf8' });
  assert.equal(left.stdout.trim(), '1', 'the other repo keeps its lane database');
  assert.equal(cli(repos[1], home, ['rm', 'feat', '--force']).code, 0);
});

test('adopt records setup failure and retries only explicitly, in place', (t) => {
  const { root, repo } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const wt = path.join(root, 'editor-tree');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'feature', wt], { cwd: repo });
  const configure = (setup) => fs.writeFileSync(path.join(repo, 'agentlanes.json'), JSON.stringify({
    database: 'none', portBase: 47650, setup,
  }));
  configure(['echo started >> attempts.txt', 'node -e "process.exit(7)"']);
  const failed = cli(wt, home, ['adopt', 'custom']);
  assert.equal(failed.code, 1);
  assert.match(failed.err, /exit 7.*\n.*--retry-setup/);
  const info = () => JSON.parse(cli(wt, home, ['info', '--json']).out);
  const before = info();
  assert.equal(before.status, 'setup-failed');
  assert.match(cli(wt, home, ['info']).out, /setup-failed/);
  assert.match(cli(wt, home, ['ls']).out, /setup-failed/);
  const attempts = () => fs.readFileSync(path.join(wt, 'attempts.txt'), 'utf8').trim().split(/\r?\n/).length;
  const retry = ['adopt', '--retry-setup'];
  for (const args of [['adopt', '--quiet'], ['adopt', 'alias'], [...retry, 'wrong'],
    [...retry, '--dry-run'], [...retry, '--no-setup'], ['adopt', '--retry-setup=false'], ['sync']]) {
    assert.equal(cli(wt, home, args).code, 1, args.join(' '));
  }
  assert.equal(attempts(), 1);
  assert.equal(cli(wt, home, retry).code, 1);
  assert.equal(info().status, 'setup-failed');
  assert.equal(attempts(), 2);
  fs.writeFileSync(path.join(wt, '.env'), 'MY_EDIT=1\n');
  fs.writeFileSync(path.join(wt, 'dev.db'), 'my-data');
  configure(['echo started >> attempts.txt', 'echo hook-output']);
  const result = cli(wt, home, [...retry, '--json']);
  assert.equal(result.code, 0, result.err);
  const ready = JSON.parse(result.out);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.setupRun, undefined);
  assert.deepEqual(info(), { ...before, status: 'ready' });
  assert.equal(fs.readFileSync(path.join(wt, '.env'), 'utf8'), 'MY_EDIT=1\n');
  assert.equal(fs.readFileSync(path.join(wt, 'dev.db'), 'utf8'), 'my-data');
  assert.equal(cli(wt, home, ['adopt', '--quiet']).code, 0);
  assert.equal(cli(wt, home, retry).code, 1);
  assert.equal(attempts(), 3);
});

test('new and retry reserve setup before running hooks, blocking nested adoption', (t) => {
  const { root, repo } = setup();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const wt = path.join(root, 'app.lanes', 'example');
  fs.writeFileSync(path.join(repo, 'agentlanes.json'), JSON.stringify({
    database: 'none', portBase: 47670, setup: ['node check.cjs'],
  }));
  const first = cli(repo, home, ['new', 'example']);
  assert.equal(first.code, 1);
  assert.match(first.err, /--retry-setup/);
  // The hook itself calls the CLI before finishing. No sleeps or race-prone polling.
  fs.writeFileSync(path.join(wt, 'check.cjs'), [
    "const { spawnSync } = require('node:child_process');",
    "const run = (...args) => spawnSync(process.execPath, [" + JSON.stringify(BIN) + ", ...args], { encoding: 'utf8' });",
    "if (JSON.parse(run('info', '--json').stdout).status !== 'setting-up') process.exit(10);",
    "if (run('adopt', '--quiet').status !== 1) process.exit(11);",
    "if (run('adopt', '--retry-setup').status !== 1) process.exit(12);",
    "if (run('rm').status !== 1) process.exit(13);",
    "if (run('sync').status !== 1) process.exit(14);",
  ].join('\n'));
  const retry = cli(wt, home, ['adopt', '--retry-setup', '--json']);
  assert.equal(retry.code, 0, retry.err);
  assert.equal(JSON.parse(retry.out).status, 'ready');
  const skipped = cli(repo, home, ['new', 'skip', '--no-setup', '--json']);
  assert.equal(skipped.code, 0, skipped.err);
  assert.equal(JSON.parse(skipped.out).status, 'ready');
});
