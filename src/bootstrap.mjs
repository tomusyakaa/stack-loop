import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LocalReviewClient } from './local-review.mjs';

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function slugify(input) {
  return String(input)
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'stack';
}

function ensureRef(repoPath, ref) {
  try {
    run('git', ['rev-parse', '--verify', ref], repoPath);
    return ref;
  } catch {
    // try origin/
    const origin = ref.startsWith('origin/') ? ref : `origin/${ref}`;
    run('git', ['rev-parse', '--verify', origin], repoPath);
    return origin;
  }
}

function commitCount(repoPath, base, branch) {
  const out = run('git', ['rev-list', '--count', `${base}..${branch}`], repoPath);
  return Number(out) || 0;
}

function writeProjectYaml({ home, slug, title, repoPath, repoName, branch, base }) {
  const dir = path.join(home, 'projects', slug);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'project.yaml');
  const yaml = `title: ${JSON.stringify(title)}
repos:
  - name: ${repoName}
    path: ${repoPath}
    branch: ${branch}
    base: ${base}
`;
  fs.writeFileSync(file, yaml, 'utf8');
  return file;
}

async function ensureLocalReview(localReviewUrl, autoStart) {
  const lr = new LocalReviewClient(localReviewUrl);
  if (await lr.ok()) return { started: false };

  if (!autoStart) {
    throw new Error(`Local Review not running at ${localReviewUrl}`);
  }

  // Absolute npx — launchd PATH is often /usr/bin:/bin only; bare 'npx' → ENOENT crash.
  const npxBin = process.env.NPX_BIN || '/opt/homebrew/bin/npx';
  const child = spawn(npxBin, ['--yes', 'local-review'], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.on('error', (err) => {
    console.error(`Failed to auto-start Local Review via ${npxBin}:`, err.message);
  });
  child.unref();

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    if (await lr.ok()) return { started: true, pid: child.pid };
  }
  throw new Error('Started Local Review but it did not become ready in 45s');
}

/**
 * Bootstrap Local Review for one selected PR slice (base..head only).
 */
export async function bootstrapSlice({ config, slice, ticketId, jobId }) {
  const repoPath = config.repoPath;
  const repoName = config.repoName ?? path.basename(repoPath);
  const home = config.localReviewHome
    ?? process.env.LOCAL_REVIEW_HOME
    ?? path.join(os.homedir(), '.local-review');

  // Fetch latest refs so base/head resolve
  try {
    run('git', ['fetch', 'origin', slice.head, slice.base, '--quiet'], repoPath);
  } catch {
    try {
      run('git', ['fetch', 'origin', '--quiet'], repoPath);
    } catch {
      /* offline / already have refs */
    }
  }

  const branch = ensureRef(repoPath, slice.head);
  const base = ensureRef(repoPath, slice.base);
  const count = commitCount(repoPath, base, branch);
  if (count === 0) {
    throw new Error(`Slice #${slice.number} has no commits between ${slice.base}..${slice.head}`);
  }

  const slug = slugify(`${ticketId}-pr-${slice.number}${jobId ? `-${jobId}` : ''}`);
  const title = `${ticketId} ${slice.label}`;

  const projectFile = writeProjectYaml({
    home,
    slug,
    title,
    repoPath,
    repoName,
    branch,
    base,
  });

  const lr = await ensureLocalReview(
    config.localReviewUrl,
    config.autoStartLocalReview !== false,
  );

  return {
    project: slug,
    branch,
    base,
    commitCount: count,
    repoName,
    projectFile,
    localReviewStarted: lr.started,
    ticketId,
    prNumber: slice.number,
    prUrl: slice.url,
    sliceLabel: slice.label,
  };
}
