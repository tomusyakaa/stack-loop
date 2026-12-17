import { EventEmitter } from 'node:events';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { runPhase } from './runner.mjs';
import { selectedFixPrompt } from './prompts.mjs';
import { ensureFixWorktree } from './worktree.mjs';

/**
 * One-shot fix pass for user-selected findings (+ optional comment).
 */
export class FixRunner extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.runs = new Map();
  }

  list() {
    return [...this.runs.values()].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  }

  get(id) {
    return this.runs.get(id) ?? null;
  }

  /**
   * @param {{
   *   ticket: string,
   *   number: number,
   *   branch?: string|null,
   *   base?: string|null,
   *   fixer?: string,
   *   comment?: string,
   *   findings: Array<Record<string, unknown>>,
   * }} opts
   */
  start(_opts) {
    throw new Error('Fix disabled — review only');
  }

  /** @deprecated permanently disabled */
  _disabledStart(opts) {
    const id = randomUUID().slice(0, 8);
    const fixer = normalizeFixer(opts.fixer ?? this.config.fixWith ?? 'cursor');
    const findings = Array.isArray(opts.findings) ? opts.findings : [];
    if (!findings.length) {
      throw new Error('Select at least one finding');
    }

    const state = {
      id,
      kind: 'fix',
      ticketId: String(opts.ticket).toUpperCase(),
      prNumber: Number(opts.number),
      fixer,
      comment: typeof opts.comment === 'string' ? opts.comment.trim() : '',
      findingIds: findings.map((f) => f.id).filter(Boolean),
      findingCount: findings.length,
      phase: 'fix',
      running: true,
      lastError: null,
      lastLog: null,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      message: `Fixing ${findings.length} finding(s) via ${fixer}`,
    };
    this.runs.set(id, state);
    this.#emit();

    void this.#run(id, opts, findings, fixer);
    return { ...state };
  }

  async #run(id, _opts, _findings, _fixer) {
    // Dead path — start() throws. Extra guard if anything calls #run.
    const cur = this.runs.get(id);
    if (cur) {
      this.runs.set(id, {
        ...cur,
        running: false,
        phase: 'blocked',
        lastError: 'Fix disabled — review only',
        message: 'Fix disabled — review only',
        updatedAt: new Date().toISOString(),
      });
      this.#emit();
    }
    return;
  }

  async #disabledRun(id, opts, findings, fixer) {
    const patch = (p) => {
      const cur = this.runs.get(id);
      if (!cur) return;
      this.runs.set(id, { ...cur, ...p, updatedAt: new Date().toISOString() });
      this.#emit();
    };

    try {
      if (!opts.branch) {
        throw new Error(
          'Fix disabled until worktree: missing branch on slice — cannot create an isolated checkout',
        );
      }

      let worktreePath;
      try {
        const wt = ensureFixWorktree({
          repoPath: this.config.repoPath,
          stateDir: this.config.stateDir,
          branch: opts.branch,
          ticketId: String(opts.ticket).toUpperCase(),
          prNumber: Number(opts.number),
        });
        worktreePath = wt.worktreePath;
        patch({
          worktreePath,
          message: `Worktree ready (${wt.reused ? 'reused' : 'created'}) — fixing via ${fixer}`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        patch({
          running: false,
          phase: 'error',
          lastError: msg,
          message: 'Fix disabled until worktree',
        });
        return;
      }

      const prompt = selectedFixPrompt({
        repoPath: worktreePath,
        worktreePath,
        mainRepoPath: this.config.repoPath,
        repoName: this.config.repoName ?? path.basename(this.config.repoPath),
        localReviewUrl: this.config.localReviewUrl,
        branch: opts.branch ?? null,
        base: opts.base ?? null,
        ticketId: String(opts.ticket).toUpperCase(),
        prNumber: Number(opts.number),
        comment: typeof opts.comment === 'string' ? opts.comment.trim() : '',
        findings,
      });

      if (fixer === 'claude-desktop') {
        // Desktop opens a folder — hand the WORKTREE, never the main checkout.
        const handed = await openInClaudeDesktop({
          repoPath: worktreePath,
          stateDir: this.config.stateDir,
          runId: id,
          prompt,
          findingCount: findings.length,
          ticketId: String(opts.ticket).toUpperCase(),
          prNumber: Number(opts.number),
        });
        patch({
          running: false,
          phase: 'handed-off',
          lastLog: handed.briefPath,
          lastError: null,
          deepLink: handed.url,
          worktreePath,
          message: `Opened Claude Desktop on worktree — confirm folder, press Send (${findings.length} findings)`,
        });
        return;
      }

      const homeLr = path.join(os.homedir(), '.local-review');
      const result = await runPhase({
        reviewer: fixer === 'claude-continue' ? 'claude' : fixer,
        cwd: worktreePath,
        mainRepoPath: this.config.repoPath,
        prompt,
        logDir: path.join(this.config.stateDir, 'logs'),
        phase: 'fix-selected',
        round: 0,
        claudeContinue: fixer === 'claude-continue',
        timeoutMs: this.config.phaseTimeoutMs ?? 8 * 60 * 1000,
        silentTimeoutMs: this.config.silentTimeoutMs ?? 0,
        pidDir: path.join(this.config.stateDir, 'pids'),
        cursor: {
          bin: this.config.cursor?.bin ?? 'agent',
          model: this.config.cursor?.model ?? null,
          reviewMode: 'force',
        },
        claude: {
          bin: this.config.claude?.bin ?? 'claude',
          model: this.config.claude?.model ?? null,
          effort: this.config.claude?.effort ?? null,
          permissionMode: this.config.claude?.permissionMode ?? 'bypassPermissions',
        },
        codex: {
          ...(this.config.codex ?? {}),
          addDir: [path.dirname(this.config.stateDir), homeLr, worktreePath],
        },
      });

      if (result.code !== 0) {
        const hint = (result.tail || '').split('\n').filter(Boolean).slice(-3).join(' | ');
        patch({
          running: false,
          phase: 'error',
          lastLog: result.logPath,
          lastError: `Fix failed (exit ${result.code}). ${hint || 'See log.'}`,
          message: 'Fix failed',
        });
        return;
      }

      patch({
        running: false,
        phase: 'done',
        lastLog: result.logPath,
        lastError: null,
        message: `Fix done (${findings.length} selected)`,
      });
    } catch (err) {
      patch({
        running: false,
        phase: 'error',
        lastError: err instanceof Error ? err.message : String(err),
        message: 'Fix failed',
      });
    }
  }

  #emit() {
    this.emit('state', { type: 'fixes', fixes: this.list() });
  }
}

function normalizeFixer(v) {
  const s = String(v ?? 'cursor').toLowerCase();
  if (
    s === 'claude'
    || s === 'claude-continue'
    || s === 'claude-desktop'
    || s === 'codex'
    || s === 'cursor'
  ) {
    return s;
  }
  return 'cursor';
}

/**
 * Hand off to Claude Desktop Code UI via deep link.
 * Full brief is written to a file (q is capped ~14k by Desktop); composer is prefilled
 * with a short instruction — user confirms folder and presses Send.
 *
 * @see https://support.claude.com/en/articles/14729294-open-claude-desktop-with-a-link
 */
async function openInClaudeDesktop({
  repoPath,
  stateDir,
  runId,
  prompt,
  findingCount,
  ticketId,
  prNumber,
}) {
  const briefDir = path.join(stateDir, 'fix-briefs');
  mkdirSync(briefDir, { recursive: true });
  const briefPath = path.join(briefDir, `${runId}.md`);
  writeFileSync(briefPath, prompt, 'utf8');

  const q = [
    `You are fixing ${findingCount} selected Local Review finding(s) for ${ticketId} PR #${prNumber}.`,
    `Read the full brief at this absolute path and follow it exactly:`,
    briefPath,
    ``,
    `Do not ask for confirmation beyond what the brief requires — fix the selected findings, reply on each Local Review thread as author "author".`,
  ].join('\n');

  // Desktop truncates q around 14k; keep well under.
  const capped = q.length > 12_000 ? `${q.slice(0, 12_000)}\n…` : q;
  const url = `claude://code/new?folder=${encodeURIComponent(repoPath)}&q=${encodeURIComponent(capped)}`;

  await new Promise((resolve, reject) => {
    execFile('open', [url], (err) => (err ? reject(err) : resolve()));
  });

  return { url, briefPath };
}
