// End-to-end: real git repo, real worktrees, real CLI process.
// Set AGENTLANES_TEST_PG=postgres://user:pass@localhost:5432 to also test Postgres cloning.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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
