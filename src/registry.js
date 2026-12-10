// One registry per machine, so port blocks never collide across repositories.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJson, writeJsonAtomic } from './util.js';

export function homeDir() {
  return process.env.AGENTLANES_HOME || path.join(os.homedir(), '.agentlanes');
}

function registryFile() {
  return path.join(homeDir(), 'registry.json');
}

export function loadRegistry() {
  const data = readJson(registryFile(), { version: 1, lanes: [] });
  if (!Array.isArray(data.lanes)) data.lanes = [];
  return data;
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run fn(registry) while holding a lock; the registry is saved afterwards. */
export async function withRegistry(fn) {
  const lock = path.join(homeDir(), 'registry.lock');
  fs.mkdirSync(homeDir(), { recursive: true });
  const deadline = Date.now() + 15000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 30000) fs.rmSync(lock, { recursive: true, force: true });
      } catch {}
      if (Date.now() > deadline) throw new Error(`Registry is locked (${lock}). Delete it if no agentlanes command is running.`);
      sleep(50);
    }
  }
  try {
    const reg = loadRegistry();
    const result = await fn(reg);
    writeJsonAtomic(registryFile(), reg);
    return result;
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

export function lanesForRepo(reg, repo) {
  return reg.lanes.filter((l) => l.repo === repo);
}

/** Find the lane that contains `dir` (e.g. process.cwd()). */
export function laneForPath(reg, dir) {
  let real = dir;
  try { real = fs.realpathSync(dir); } catch {}
  return reg.lanes
    .filter((l) => real === l.path || real.startsWith(l.path + path.sep))
    .sort((a, b) => b.path.length - a.path.length)[0];
}
