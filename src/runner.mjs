import { spawn, execFileSync } from 'node:child_process';
import {
  createWriteStream,
  writeFileSync,
  readFileSync,
  existsSync,
  unlinkSync,
  mkdirSync,
  readdirSync,
} from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { assertFixCwdNotMain } from './worktree.mjs';

/**
 * Run a reviewer phase with Cursor Agent, Claude Code, or Codex.
 *
 * ABSOLUTE RULE: Stack Loop is REVIEW ONLY. Fix phases are refused.
 * Reviewers must POST findings to Local Review (127.0.0.1:5622) but must not
 * edit the repo or mutate git. Modes:
 * - Cursor: --mode ask (+ --force so curl/network is allowed)
 * - Claude: --permission-mode plan (+ Edit/Write tools denied; Bash/curl kept)
 * - Codex: workspace-write + sandbox_workspace_write.network_access=true
 *   (`-s read-only` blocks network → REVIEW_DONE open=0). Never danger-bypass.
 * Prompts still forbid file edits and git mutations even if the sandbox can write.
 *
 * Critical reliability rules:
 * - children are NOT detached (no PPID=1 orphans that steal API quota forever)
 * - PIDs recorded under pidDir for cleanup
 * - prefer stream-json so UI gets live progress
 * - hard timeout always; silent-hang only when silentTimeoutMs > 0 (0 = off).
 *   Thinking models often go quiet for minutes between tool results — do not default-kill.
 */
export async function runPhase({
  reviewer = 'cursor',
  cwd,
  mainRepoPath = null,
  prompt,
  logDir,
  phase,
  round,
  codex = {},
  cursor = {},
  claude = {},
  claudeContinue = false,
  timeoutMs = 8 * 60 * 1000,
  silentTimeoutMs = 0,
  signal = null,
  onProgress = null,
  pidDir = null,
}) {
  await mkdir(logDir, { recursive: true });
  if (pidDir) mkdirSync(pidDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeRev = String(reviewer).replace(/[^a-z0-9-]/gi, '_');
  const logPath = path.join(logDir, `${stamp}-r${round}-${phase}-${safeRev}.log`);
  const out = createWriteStream(logPath, { flags: 'a' });

  try {
    if (String(phase || '').startsWith('fix')) {
      throw new Error('Fix disabled — review only');
    }
    if (mainRepoPath) {
      assertFixCwdNotMain({ cwd, repoPath: mainRepoPath, phase });
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    out.write(`# BLOCKED ${new Date().toISOString()}\n# ${msg}\n`);
    out.end();
    return {
      code: 1,
      logPath,
      tail: msg,
      reviewer,
      timedOut: false,
      silentHang: false,
      aborted: false,
      blocked: true,
    };
  }

  let built;
  if (reviewer === 'codex') {
    built = buildCodex({ cwd, prompt, codex });
  } else if (reviewer === 'claude' || reviewer === 'claude-continue') {
    built = buildClaude({
      cwd,
      prompt,
      claude,
      phase,
      continueSession: claudeContinue || reviewer === 'claude-continue',
    });
  } else {
    built = buildCursorAgent({ cwd, prompt, phase, cursor });
  }
  const { bin, args, streamJson, sandboxLabel = null } = built;

  out.write(`# reviewer=${reviewer}\n# cwd=${cwd}\n# started=${new Date().toISOString()}\n# sandbox=${sandboxLabel ?? 'n/a'}\n# ${bin} ${args.map(shellQuote).join(' ')}\n\n`);

  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let silentHang = false;
    let aborted = false;
    let tail = '';
    let lastOutputAt = Date.now();
    let bytes = 0;
    let pidFile = null;

    const child = spawn(bin, args, {
      cwd,
      env: {
        ...process.env,
        STACK_LOOP_JOB: String(phase),
        STACK_LOOP_REVIEWER: String(reviewer),
        CI: '1',
        TERM: 'dumb',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
    });

    if (child.pid && pidDir) {
      pidFile = path.join(pidDir, `${child.pid}.pid`);
      try {
        writeFileSync(pidFile, JSON.stringify({
          pid: child.pid,
          reviewer,
          phase,
          startedAt: new Date().toISOString(),
          logPath,
        }));
      } catch { /* ignore */ }
    }

    const finish = (code) => {
      if (settled) return;
      settled = true;
      clearInterval(watchdog);
      clearTimeout(hardTimer);
      try { signal?.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
      if (pidFile) {
        try { unlinkSync(pidFile); } catch { /* ignore */ }
      }
      try {
        out.write(`\n# finished=${new Date().toISOString()} code=${code} timedOut=${timedOut} silentHang=${silentHang} aborted=${aborted}\n`);
      } catch { /* ignore */ }
      out.end();
      resolve({
        code: code ?? 1,
        logPath,
        tail,
        reviewer,
        timedOut,
        silentHang,
        aborted,
      });
    };

    const killTree = (sig = 'SIGTERM') => {
      if (!child.pid) return;
      try { child.kill(sig); } catch { /* ignore */ }
      try {
        execFileSync('pkill', ['-' + sig.replace('SIG', ''), '-P', String(child.pid)], { stdio: 'ignore' });
      } catch { /* ignore */ }
    };

    const onAbort = () => {
      aborted = true;
      out.write('\n# abort requested\n');
      killTree('SIGTERM');
      setTimeout(() => killTree('SIGKILL'), 1500);
    };

    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    const noteProgress = (line, heartbeat = false) => {
      if (typeof onProgress !== 'function') return;
      try {
        onProgress({ logPath, bytes, tail, line, heartbeat });
      } catch { /* ignore */ }
    };

    const append = (chunk) => {
      const text = chunk.toString();
      bytes += text.length;
      lastOutputAt = Date.now();
      out.write(text);
      tail = (tail + text).slice(-8000);

      let line = text.split('\n').filter(Boolean).slice(-1)[0] ?? '';
      if (streamJson) {
        for (const raw of text.split('\n')) {
          if (!raw.trim()) continue;
          try {
            const label = progressLabel(JSON.parse(raw));
            if (label) line = label;
          } catch { /* plain / partial JSON */ }
        }
      }
      noteProgress(line);
    };

    child.stdout.on('data', append);
    child.stderr.on('data', append);
    child.on('close', (code) => finish(code ?? 1));
    child.on('error', (err) => {
      out.write(String(err));
      finish(1);
    });

    const hardTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      out.write(`\n# phase timeout after ${timeoutMs}ms\n`);
      killTree('SIGTERM');
      setTimeout(() => { if (!settled) killTree('SIGKILL'); }, 4000);
    }, Math.max(60_000, timeoutMs));

    // 0 / negative = disabled. Never invent a default kill — Opus/Cursor thinking
    // routinely goes 5–10+ min without a stdout byte after a tool_result.
    const effectiveSilent = streamJson && silentTimeoutMs > 0 ? silentTimeoutMs : 0;
    let silentKillArmed = false;

    const watchdog = setInterval(() => {
      if (settled) return;
      const quiet = Date.now() - lastOutputAt;
      if (quiet > 10_000) {
        noteProgress(`(running ${Math.round(quiet / 1000)}s, waiting for agent output)`, true);
      }
      if (effectiveSilent > 0 && !silentKillArmed && quiet >= effectiveSilent) {
        silentKillArmed = true;
        silentHang = true;
        out.write(`\n# silent hang: no stream for ${quiet}ms — killing\n`);
        killTree('SIGTERM');
        setTimeout(() => { if (!settled) killTree('SIGKILL'); }, 4000);
      }
    }, 5000);
  });
}

/** Short UI label from Cursor/Claude/Codex stream-json events (incl. nested stream_event). */
function progressLabel(ev) {
  if (!ev || typeof ev !== 'object') return '';
  const inner = ev.type === 'stream_event' && ev.event ? ev.event : ev;

  if (inner.type === 'assistant' && inner.message?.content) {
    const t = inner.message.content.map((c) => c.text || c.thinking || c.name || '').filter(Boolean).join(' ');
    if (t) return t.slice(0, 160);
  }
  if (inner.type === 'thinking') {
    const t = inner.text || inner.thinking || '';
    return t ? `thinking: ${String(t).slice(0, 140)}` : 'thinking…';
  }
  if (inner.type === 'content_block_start' && inner.content_block?.type === 'thinking') {
    return 'thinking…';
  }
  if (inner.type === 'content_block_delta') {
    const d = inner.delta ?? {};
    const t = d.text || d.thinking || d.partial_json || '';
    if (t) return String(t).slice(0, 160);
    if (d.type === 'thinking_delta') return 'thinking…';
  }
  if (inner.type === 'tool_call' || inner.type === 'tool_use' || inner.name) {
    return `tool:${inner.name || inner.toolName || inner.type}`;
  }
  if (inner.type === 'tool_result' || inner.type === 'user') {
    return 'tool_result';
  }
  if (inner.type === 'ping' || inner.status === 'requesting') {
    return 'requesting…';
  }
  if (ev.type === 'system' && ev.subtype === 'status') {
    return `status:${ev.status || 'ok'}`;
  }
  if (inner.type) return String(inner.type);
  if (ev.type) return String(ev.type);
  return '';
}

/**
 * Kill leftover stack-loop reviewer processes (orphans + pid files).
 */
export function cleanupOrphanReviewers({ pidDir = null } = {}) {
  const killed = [];

  if (pidDir && existsSync(pidDir)) {
    for (const name of readdirSync(pidDir)) {
      if (!name.endsWith('.pid')) continue;
      const file = path.join(pidDir, name);
      try {
        const meta = JSON.parse(readFileSync(file, 'utf8'));
        if (meta.pid) {
          try {
            process.kill(meta.pid, 'SIGTERM');
            killed.push(meta.pid);
          } catch { /* gone */ }
        }
      } catch { /* ignore */ }
      try { unlinkSync(file); } catch { /* ignore */ }
    }
  }

  try {
    const out = execFileSync('ps', ['-ax', '-o', 'pid=,command='], { encoding: 'utf8' });
    for (const line of out.split('\n')) {
      if (!line.includes('automated stack-loop')) continue;
      const pid = Number(line.trim().split(/\s+/)[0]);
      if (!pid || pid === process.pid) continue;
      try {
        process.kill(pid, 'SIGTERM');
        killed.push(pid);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  return [...new Set(killed)];
}

/**
 * Build Codex `-s` / `-c` sandbox flags for review-only LR posting.
 *
 * Codex `-s` values are only: read-only | workspace-write | danger-full-access.
 * `read-only` has no network → curl to Local Review fails.
 * Prefer permission-profile (FS read-only + network) when configured; otherwise
 * workspace-write + network_access (prompt still bans edits). Never danger-bypass.
 */
export function resolveCodexSandboxArgs(codex = {}) {
  const mode = String(codex.sandbox || 'workspace-write').toLowerCase();
  const wantNet = codex.networkForLocalReview !== false;
  const args = [];
  let label;

  if (!wantNet) {
    args.push('-s', 'read-only');
    label = 'read-only';
  } else if (
    mode === 'read-only'
    || mode === 'permission-profile'
    || mode === 'read-only-network'
  ) {
    // Beta permission profiles: no -s. FS read-only + network (no proxy → direct net).
    // Do not set domain allowlists — with network_proxy they would block npx.
    args.push(
      '-c', 'default_permissions="stack-loop-review"',
      '-c', 'permissions.stack-loop-review.extends=":read-only"',
      '-c', 'permissions.stack-loop-review.network.enabled=true',
    );
    label = 'permission-profile:read-only+network';
  } else {
    // Reliable path (default): workspace can write, but prompts forbid edits/git.
    args.push(
      '-s', 'workspace-write',
      '-c', 'sandbox_workspace_write.network_access=true',
    );
    label = 'workspace-write+network';
  }

  return { args, label };
}

function buildCodex({ cwd, prompt, codex }) {
  const bin = codex.bin ?? 'codex';
  const { args: sandboxArgs, label } = resolveCodexSandboxArgs(codex);
  // REVIEW ONLY: never --dangerously-bypass-approvals-and-sandbox.
  const args = [
    'exec',
    '-C', cwd,
    ...sandboxArgs,
  ];
  if (codex.model) args.push('-m', codex.model);
  for (const dir of codex.addDir ?? []) {
    args.push('--add-dir', dir);
  }
  args.push(prompt);
  return { bin, args, streamJson: false, sandboxLabel: label };
}

function buildCursorAgent({ cwd, prompt, phase, cursor }) {
  const bin = cursor.bin ?? 'agent';
  const format = cursor.outputFormat ?? 'stream-json';
  const args = [
    '-p',
    '--trust',
    // Allow shell/curl to Local Review in ask mode (otherwise network may be denied).
    '--force',
    '--workspace', cwd,
    '--output-format', format,
  ];
  if (format === 'stream-json') args.push('--stream-partial-output');
  if (cursor.model) args.push('--model', cursor.model);
  // REVIEW ONLY: ask mode — no tree writes. Ask still allows network to LR.
  args.push('--mode', 'ask');
  args.push(prompt);
  return { bin, args, streamJson: format === 'stream-json' };
}

function buildClaude({ cwd, prompt, claude, phase, continueSession = false }) {
  const bin = claude.bin ?? 'claude';
  const format = claude.outputFormat ?? 'stream-json';
  // REVIEW ONLY: plan mode. Never --dangerously-skip-permissions.
  // Deny Edit/Write so plan cannot mutate the tree; keep Bash for curl → Local Review.
  const args = [
    '-p',
    '--output-format', format,
    '--verbose',
    '--permission-mode', 'plan',
    '--disallowed-tools', 'Edit,Write,NotebookEdit',
    '--add-dir', cwd,
  ];
  if (format === 'stream-json') args.push('--include-partial-messages');
  if (continueSession) args.push('-c');
  if (claude.model) args.push('--model', claude.model);
  if (claude.effort) args.push('--effort', claude.effort);
  args.push(prompt);
  return { bin, args, streamJson: format === 'stream-json' };
}

function shellQuote(s) {
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(s)) return s;
  return `'${String(s).replaceAll("'", `'\\''`)}'`;
}
