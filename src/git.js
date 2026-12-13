import fs from 'node:fs';
import path from 'node:path';
import { LaneError, sh, shOk } from './util.js';

/** The main checkout of the repository that contains `cwd` (even from inside a worktree). */
export function mainRepoRoot(cwd = process.cwd()) {
  const r = sh('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd });
  if (r.code !== 0) throw new LaneError('Not inside a git repository.');
  const common = r.stdout.trim();
  if (path.basename(common) !== '.git') {
    throw new LaneError('Bare repositories are not supported yet; run agentlanes from a normal checkout.');
  }
  return fs.realpathSync(path.dirname(common));
}

export function worktreeRoot(cwd = process.cwd()) {
  return fs.realpathSync(shOk('git', ['rev-parse', '--show-toplevel'], { cwd }).trim());
}

export function branchExists(repo, branch) {
  return sh('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo }).code === 0;
}

export function currentBranch(dir) {
  return sh('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir }).stdout.trim();
}

export function addWorktree(repo, dir, branch, base) {
  const args = branchExists(repo, branch)
    ? ['worktree', 'add', dir, branch]
    : ['worktree', 'add', '-b', branch, dir, ...(base ? [base] : [])];
  shOk('git', args, { cwd: repo });
}

export function removeWorktree(repo, dir, force) {
  shOk('git', ['worktree', 'remove', ...(force ? ['--force'] : []), dir], { cwd: repo });
}

/** Forget worktrees whose folder was deleted by hand. */
export function pruneWorktrees(repo) {
  return sh('git', ['worktree', 'prune'], { cwd: repo });
}

/** True when `branch` is fully merged into `into` (default: the current HEAD of the main checkout). */
export function isMerged(repo, branch, into = 'HEAD') {
  return sh('git', ['merge-base', '--is-ancestor', branch, into], { cwd: repo }).code === 0;
}

export function deleteBranch(repo, branch, force) {
  return sh('git', ['branch', force ? '-D' : '-d', branch], { cwd: repo });
}

export function trackedFiles(repo) {
  const out = shOk('git', ['ls-files', '-z'], { cwd: repo, maxBuffer: 256 * 1024 * 1024 });
  return new Set(out.split('\0').filter(Boolean));
}
