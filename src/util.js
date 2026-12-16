import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export class LaneError extends Error {}

export function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', ...opts });
  if (r.error) {
    if (r.error.code === 'ENOENT') throw new LaneError(`\`${cmd}\` was not found on your PATH`);
    throw r.error;
  }
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

export function shOk(cmd, args, opts = {}) {
  const r = sh(cmd, args, opts);
  if (r.code !== 0) {
    throw new LaneError(`${cmd} ${args.join(' ')} failed:\n${(r.stderr || r.stdout).trim()}`);
  }
  return r.stdout;
}

export function hasCommand(cmd) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8' });
  return r.status === 0;
}

/** Pipe `a` into `b` (like `a | b`) without a shell. Resolves with b's exit status. */
export function pipe([cmdA, argsA, optsA = {}], [cmdB, argsB, optsB = {}]) {
  return new Promise((resolve, reject) => {
    const a = spawn(cmdA, argsA, { ...optsA, stdio: ['ignore', 'pipe', 'pipe'] });
    const b = spawn(cmdB, argsB, { ...optsB, stdio: ['pipe', 'pipe', 'pipe'] });
    let errA = '';
    let errB = '';
    a.stderr.on('data', (d) => (errA += d));
    b.stderr.on('data', (d) => (errB += d));
    b.stdout.resume();
    a.stdout.pipe(b.stdin);
    a.on('error', reject);
    b.on('error', reject);
    let codeA = null;
    a.on('close', (c) => (codeA = c));
    b.on('close', (codeB) => {
      if (codeA !== 0 || codeB !== 0) {
        reject(new LaneError(`${cmdA} | ${cmdB} failed:\n${(errA + errB).trim()}`));
      } else resolve();
    });
  });
}

/** Run a shell command line (user hook) with inherited stdio. */
export function runShell(line, { cwd, env, stdoutToStderr = false }) {
  return new Promise((resolve, reject) => {
    const stdio = stdoutToStderr ? ['ignore', process.stderr, 'inherit'] : 'inherit';
    const child = spawn(line, { cwd, env, stdio, shell: true });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve(signal ? 1 : code ?? 0));
  });
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return fallback;
    throw new LaneError(`Could not parse ${file}: ${e.message}`);
  }
}

export function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

export function slug(s) {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (n) => (s) => (tty ? `\x1b[${n}m${s}\x1b[0m` : String(s));
export const color = { bold: c(1), dim: c(90), green: c(32), yellow: c(33), cyan: c(36), red: c(31) };
