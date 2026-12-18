#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../src/server.mjs';
import { JobManager } from '../src/jobs.mjs';
import { cleanupOrphanReviewers } from '../src/runner.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const stateDir = path.join(root, '.state');
const configPath = process.env.STACK_LOOP_CONFIG
  ?? path.join(root, 'config.json');

/**
 * Resolve reviewer CLI bins to absolute paths.
 * LaunchAgent default PATH is /usr/bin:/bin — bare `agent`/`claude`/`npx` → spawn ENOENT.
 * Prefer config absolute bins; otherwise search process PATH + ~/.local/bin + Homebrew.
 */
function isExecutable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveBin(bin, fallbacks = []) {
  const candidates = [bin, ...fallbacks].filter(Boolean);
  const pathDirs = [
    ...(process.env.PATH ? process.env.PATH.split(path.delimiter) : []),
    path.join(process.env.HOME || '', '.local/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  for (const c of candidates) {
    if (!c) continue;
    if (path.isAbsolute(c)) {
      if (fs.existsSync(c) && isExecutable(c)) return c;
      continue;
    }
    for (const dir of pathDirs) {
      const full = path.join(dir, c);
      if (fs.existsSync(full) && isExecutable(full)) return full;
    }
  }
  return bin; // last resort — spawn will surface ENOENT clearly
}

function loadConfig() {
  const example = JSON.parse(
    fs.readFileSync(path.join(root, 'config.example.json'), 'utf8'),
  );
  let user = {};
  if (fs.existsSync(configPath)) {
    user = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  }
  // Stack Loop lives outside Tools; default still reviews Tools.
  const repoPath = user.repoPath
    ?? '/Users/tomusiakanton/work/Tools';
  const cursor = { ...(example.cursor ?? {}), ...(user.cursor ?? {}), reviewMode: 'ask' };
  const claude = {
    ...(example.claude ?? {}),
    ...(user.claude ?? {}),
    // Plan mode only — never bypassPermissions / skip-permissions.
    permissionMode: 'plan',
  };
  const codex = {
    ...example.codex,
    ...(user.codex ?? {}),
    // Never --dangerously-bypass-approvals-and-sandbox.
    // Default workspace-write + network_access so curl to Local Review works
    // (`-s read-only` blocks network). Prompts still forbid edits/git.
    fullAuto: false,
    sandbox: (user.codex?.sandbox ?? example.codex?.sandbox ?? 'workspace-write'),
    networkForLocalReview: true,
  };
  cursor.bin = resolveBin(cursor.bin, ['agent']);
  claude.bin = resolveBin(claude.bin, ['claude']);
  codex.bin = resolveBin(codex.bin, [
    'codex',
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  ]);
  return {
    ...example,
    ...user,
    defaultReviewer: user.defaultReviewer ?? example.defaultReviewer ?? 'cursor',
    defaultRules: user.defaultRules ?? example.defaultRules ?? [
      'architecture & domain logic first',
      'logic is correct',
      'No full test suite. No skill rabbit holes. GitHub CI owns phpstan/phpunit/ecs.',
    ].join('\n'),
    // Fix path permanently disabled — review only. Ignore fixWith.
    fixDisabled: true,
    codex,
    cursor,
    claude,
    repoPath,
    stateDir,
    uiPort: Number(user.uiPort ?? example.uiPort ?? 5630),
  };
}

fs.mkdirSync(stateDir, { recursive: true });
const config = loadConfig();
const orphanKilled = cleanupOrphanReviewers({
  pidDir: path.join(stateDir, 'pids'),
});
const jobs = new JobManager(config);
// FixRunner intentionally not wired — review only.
const server = createServer({ jobs, fixes: null, config, configPath });

server.listen(config.uiPort, '127.0.0.1', async () => {
  const list = await jobs.bootstrap();
  console.log(`Stack Loop UI: http://127.0.0.1:${config.uiPort}`);
  console.log(`Config: ${configPath}`);
  console.log(`Repo: ${config.repoPath}`);
  console.log(`Mode: REVIEW ONLY (Fix disabled)`);
  console.log(`Bins: cursor=${config.cursor.bin} claude=${config.claude.bin} codex=${config.codex.bin}`);
  console.log(`Jobs restored: ${list.length}`);
  if (orphanKilled.length) {
    console.log(`Killed orphan reviewers: ${orphanKilled.join(', ')}`);
  }
});
