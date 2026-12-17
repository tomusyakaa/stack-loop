import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Isolated git worktrees for Stack Loop fix agents.
 *
 * NEVER run a mutating fix agent with cwd = the user's main checkout.
 * Fix work happens only under `<stack-loop-home>/.worktrees/` (disabled while review-only).
 */

export function worktreesRoot(stateDir) {
  return path.join(path.dirname(stateDir), '.worktrees');
}

/**
 * Resolve (create/reuse) a dedicated worktree for fixing `branch`.
 *
 * @param {{
 *   repoPath: string,
 *   stateDir: string,
 *   branch: string,
 *   ticketId?: string|null,
 *   prNumber?: number|null,
 * }} opts
 * @returns {{ worktreePath: string, branch: string, created: boolean, reused: boolean }}
 */
export function ensureFixWorktree(opts) {
  const repoPath = path.resolve(opts.repoPath);
  const branch = String(opts.branch || '').trim();
  if (!branch) {
    throw new Error('Fix disabled until worktree: missing branch for isolated checkout');
  }

  assertNotMainCheckout(repoPath, branch);

  const root = worktreesRoot(opts.stateDir);
  fs.mkdirSync(root, { recursive: true });

  const slug = worktreeSlug({
    branch,
    ticketId: opts.ticketId,
    prNumber: opts.prNumber,
  });
  const worktreePath = path.join(root, slug);

  if (fs.existsSync(worktreePath)) {
    // Reuse: ensure it is on the intended branch and up to date with refs in main repo.
    git(repoPath, ['worktree', 'prune']);
    const here = git(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    if (here !== branch) {
      // Detached or wrong branch — force onto target (branch is free in main).
      git(worktreePath, ['checkout', '-B', branch, `refs/heads/${branch}`]);
    } else {
      // Fast-forward worktree tip to current branch tip from shared object store.
      const tip = git(repoPath, ['rev-parse', `refs/heads/${branch}`]).trim();
      const wtTip = git(worktreePath, ['rev-parse', 'HEAD']).trim();
      if (tip !== wtTip) {
        git(worktreePath, ['reset', '--hard', tip]);
      }
    }
    return { worktreePath, branch, created: false, reused: true };
  }

  // Fresh worktree checking out the PR branch (guaranteed not checked out in main).
  git(repoPath, [
    'worktree',
    'add',
    '-B',
    branch,
    worktreePath,
    `refs/heads/${branch}`,
  ]);

  return { worktreePath, branch, created: true, reused: false };
}

/**
 * Refuse fix if `branch` is checked out in the user's main Tools tree.
 * A branch can only be checked out in one worktree; mutating it under the user's
 * feet is exactly the bug that soft-reset their real checkout.
 */
export function assertNotMainCheckout(repoPath, branch) {
  const mainBranch = currentBranch(repoPath);
  if (mainBranch && mainBranch === branch) {
    throw new Error(
      `Fix disabled until worktree: branch "${branch}" is checked out in your main Tools tree `
      + `(${repoPath}). Switch that checkout to another branch (e.g. master), then retry — `
      + `fix agents only run in an isolated worktree under stack-loop/.worktrees/.`,
    );
  }

}

/**
 * Hard gate: fix cwd must not be the configured main repoPath.
 */
export function assertFixCwdNotMain({ cwd, repoPath, phase }) {
  const phaseName = String(phase || '');
  if (!phaseName.startsWith('fix')) return;
  const a = path.resolve(cwd || '');
  const b = path.resolve(repoPath || '');
  if (!a || !b) {
    throw new Error('Fix disabled until worktree: missing cwd/repoPath');
  }
  if (a === b) {
    throw new Error(
      'Fix disabled until worktree: refusing to spawn a fix agent with cwd=main checkout. '
      + 'Isolated worktree is required.',
    );
  }
}

export function currentBranch(repoPath) {
  try {
    const name = git(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    if (!name || name === 'HEAD') return null;
    return name;
  } catch {
    return null;
  }
}

function worktreeSlug({ branch, ticketId, prNumber }) {
  const ticket = String(ticketId || 'ticket').toUpperCase().replace(/[^A-Z0-9-]/g, '');
  const pr = prNumber != null && Number.isFinite(Number(prNumber))
    ? `pr-${Number(prNumber)}`
    : 'pr-unknown';
  const fromBranch = String(branch)
    .replace(/^task\//, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `stack-loop-${ticket}-${pr}-${fromBranch || 'slice'}`.toLowerCase();
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}
