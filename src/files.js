// Find the untracked files a fresh worktree is missing: .env files, local
// SQLite databases and anything listed under "copy" in the config.
import fs from 'node:fs';
import path from 'node:path';
import { trackedFiles } from './git.js';

const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.venv', 'venv', 'env', '__pycache__', 'dist', 'build', 'out', '.next', '.nuxt',
  '.svelte-kit', '.turbo', '.cache', '.parcel-cache', 'coverage', 'target', 'vendor', '.gradle', '.idea',
  '.terraform', 'Pods', 'DerivedData', '.claude', '.cursor', '.agentlanes',
]);

const TEMPLATE_RE = /\.(example|sample|template|dist|defaults?)$/i;
const SQLITE_RE = /\.(db|sqlite|sqlite3|db3)$/i;

export function isEnvFile(name) {
  return (name === '.env' || name.startsWith('.env.') || name.endsWith('.env')) && !TEMPLATE_RE.test(name);
}

export function isSqliteFile(name) {
  return SQLITE_RE.test(name);
}

function globToRegex(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\0').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp('^' + esc.replace(/\0/g, '(?:.*/)?') + '$');
}

/**
 * Walk the main checkout and return repo-relative paths (posix style) of untracked
 * files to copy, grouped as { env: [], sqlite: [], extra: [] }.
 */
export function findFilesToCopy(repo, { copy = [], maxDepth = 6 } = {}) {
  const tracked = trackedFiles(repo);
  const extraRes = copy.map(globToRegex);
  const out = { env: [], sqlite: [], extra: [] };
  const walk = (dir, rel, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || depth >= maxDepth) continue;
        if (fs.existsSync(path.join(abs, '.git'))) continue; // nested worktree / submodule
        walk(abs, r, depth + 1);
        continue;
      }
      if (!e.isFile() || tracked.has(r)) continue;
      if (extraRes.some((re) => re.test(r))) out.extra.push(r);
      else if (isEnvFile(e.name)) out.env.push(r);
      else if (isSqliteFile(e.name)) out.sqlite.push(r);
    }
  };
  walk(repo, '', 0);
  for (const k of Object.keys(out)) out[k].sort();
  return out;
}

export function copyFile(fromRoot, toRoot, rel) {
  const dest = path.join(toRoot, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(fromRoot, rel), dest);
  // SQLite write-ahead log files hold uncommitted pages; copy them too.
  for (const side of ['-wal', '-shm']) {
    const src = path.join(fromRoot, rel + side);
    if (fs.existsSync(src)) fs.copyFileSync(src, dest + side);
  }
}
