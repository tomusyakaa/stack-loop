import { EventEmitter } from 'node:events';
import path from 'node:path';
import os from 'node:os';
import { LocalReviewClient } from './local-review.mjs';
import { runPhase } from './runner.mjs';
import { reviewPrompt } from './prompts.mjs';
import { bootstrapSlice } from './bootstrap.mjs';
import { findSlice } from './tickets.mjs';

const PHASES = {
  idle: 'idle',
  bootstrapping: 'bootstrapping',
  review: 'review',
  // fix phase kept for state restore display only — never executed
  fix: 'fix',
  ready: 'ready',
  stopped: 'stopped',
  error: 'error',
};

const REVIEWERS = new Set(['cursor', 'claude', 'codex']);

export class StackOrchestrator extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.lr = new LocalReviewClient(config.localReviewUrl);
    this.state = {
      id: config.jobId ?? null,
      phase: PHASES.idle,
      turn: 'human',
      round: 0,
      maxRounds: config.maxRounds ?? 8,
      reviewer: config.defaultReviewer ?? 'cursor',
      rules: null,
      project: null,
      ticketId: null,
      prNumber: null,
      prUrl: null,
      sliceLabel: null,
      branch: null,
      base: null,
      commitCount: null,
      repoPath: config.repoPath,
      repoName: config.repoName,
      openThreads: null,
      lastError: null,
      lastLog: null,
      lastActivity: null,
      history: [],
      running: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.#timer = null;
    this.#busy = false;
    this.#abort = null;
  }

  #timer;
  #busy;
  /** @type {AbortController | null} */
  #abort;

  /**
   * Rebuild a stopped / historical job from a persisted snapshot (no loop).
   */
  static fromSnapshot(config, snap) {
    const orch = new StackOrchestrator({
      ...config,
      jobId: snap.id,
      project: snap.project ?? null,
      repoName: snap.repoName ?? config.repoName,
    });
    orch.state = {
      ...orch.state,
      ...snap,
      id: snap.id,
      history: Array.isArray(snap.history) ? [...snap.history] : [],
      running: false,
    };
    if (snap.project) orch.config.project = snap.project;
    return orch;
  }

  /** Patch metadata without starting the loop (adopt / refresh). */
  applyMeta(patch) {
    this.#set(patch);
    if (patch.project) this.config.project = patch.project;
  }

  snapshot() {
    return { ...this.state, history: [...this.state.history] };
  }

  #set(patch) {
    this.state = {
      ...this.state,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.emit('state', this.snapshot());
  }

  #log(kind, message, extra = {}) {
    const entry = {
      at: new Date().toISOString(),
      kind,
      message,
      ...extra,
    };
    this.state.history = [...this.state.history.slice(-199), entry];
    this.emit('state', this.snapshot());
  }

  #reviewerAuthor() {
    if (this.state.reviewer === 'codex') return 'codex';
    if (this.state.reviewer === 'claude') return 'claude';
    return 'cursor';
  }

  #phaseOpts(phase, prompt, { cwd = null } = {}) {
    const homeLr = path.join(os.homedir(), '.local-review');
    this.#abort?.abort();
    this.#abort = new AbortController();
    let progressAt = 0;
    // REVIEW ONLY: main checkout. Modes allow LR network; prompts forbid edits/git.
    const resolvedCwd = cwd ?? this.config.repoPath;
    return {
      reviewer: this.state.reviewer,
      cwd: resolvedCwd,
      mainRepoPath: this.config.repoPath,
      prompt,
      logDir: path.join(this.config.stateDir, 'logs'),
      phase,
      round: this.state.round,
      timeoutMs: this.config.phaseTimeoutMs ?? 8 * 60 * 1000,
      silentTimeoutMs: this.config.silentTimeoutMs ?? 0,
      pidDir: path.join(this.config.stateDir, 'pids'),
      signal: this.#abort.signal,
      onProgress: (p) => {
        const now = Date.now();
        if (now - progressAt < 2000 && !p.heartbeat) return;
        progressAt = now;
        this.#set({
          lastLog: p.logPath ?? this.state.lastLog,
          lastActivity: p.line || p.heartbeat || 'running…',
        });
      },
      codex: {
        ...(this.config.codex ?? {}),
        fullAuto: false,
        // Do not force read-only here — that blocks network to Local Review.
        sandbox: this.config.codex?.sandbox ?? 'workspace-write',
        networkForLocalReview: this.config.codex?.networkForLocalReview !== false,
        addDir: [this.config.stateDir, homeLr, resolvedCwd].filter(Boolean),
      },
      cursor: {
        bin: this.config.cursor?.bin ?? 'agent',
        model: this.config.cursor?.model ?? null,
        reviewMode: 'ask',
      },
      claude: {
        bin: this.config.claude?.bin ?? 'claude',
        model: this.config.claude?.model ?? null,
        effort: this.config.claude?.effort ?? null,
        permissionMode: 'plan',
      },
    };
  }

  /**
   * @param {{ ticket: string, number: number, reviewer?: string, rules?: string }} selection
   */
  async start(selection) {
    if (this.state.running) return;
    if (!selection?.ticket || !selection?.number) {
      this.#set({
        phase: PHASES.error,
        turn: 'human',
        lastError: 'Pick a ticket and a slice first',
      });
      return;
    }
    if (!this.config.repoPath) {
      this.#set({ phase: PHASES.error, lastError: 'repoPath missing', turn: 'human' });
      return;
    }

    const reviewer = REVIEWERS.has(selection.reviewer)
      ? selection.reviewer
      : (this.config.defaultReviewer ?? 'cursor');
    const rules = typeof selection.rules === 'string' && selection.rules.trim()
      ? selection.rules
      : (this.config.defaultRules ?? '');

    this.#set({
      id: selection.jobId ?? this.state.id ?? this.config.jobId,
      running: true,
      phase: PHASES.bootstrapping,
      turn: 'system',
      round: 0,
      lastError: null,
      reviewer,
      rules,
      ticketId: String(selection.ticket).toUpperCase(),
      prNumber: Number(selection.number),
    });
    this.#log('system', `Selected ${selection.ticket} PR #${selection.number} · reviewer=${reviewer}`);

    try {
      const { slice } = findSlice({
        repoPath: this.config.repoPath,
        ticket: selection.ticket,
        number: selection.number,
      });
      const boot = await bootstrapSlice({
        config: this.config,
        slice,
        ticketId: String(selection.ticket).toUpperCase(),
        jobId: this.state.id,
      });
      this.config.project = boot.project;
      this.config.repoName = boot.repoName;
      this.#set({
        project: boot.project,
        branch: boot.branch,
        base: boot.base,
        commitCount: boot.commitCount,
        repoName: boot.repoName,
        prUrl: boot.prUrl,
        sliceLabel: boot.sliceLabel,
      });
      this.#log(
        'system',
        `Reviewing ${boot.sliceLabel}: ${boot.base}..${boot.branch} (${boot.commitCount} commits)`,
      );
      if (boot.localReviewStarted) {
        this.#log('system', 'Started Local Review automatically');
      }
    } catch (err) {
      this.#set({
        running: false,
        phase: PHASES.error,
        turn: 'human',
        lastError: err instanceof Error ? err.message : String(err),
      });
      this.#log('error', this.state.lastError);
      return;
    }

    this.#set({ phase: PHASES.review, turn: 'reviewer' });
    this.#log('system', `Loop started for ${this.config.project} with ${reviewer}`);
    void this.#tick();
  }

  stop() {
    this.#abort?.abort();
    this.#abort = null;
    this.#set({ running: false, phase: PHASES.stopped, turn: 'human', lastActivity: 'stopped' });
    this.#log('system', 'Loop stopped (killed active reviewer if any)');
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  async #tick() {
    if (!this.state.running || this.#busy) return;
    this.#busy = true;
    try {
      if (this.state.phase === PHASES.review) {
        await this.#runReview();
      } else if (this.state.phase === PHASES.fix) {
        // Fix permanently disabled — review only.
        this.#set({
          running: false,
          phase: PHASES.ready,
          turn: 'human',
          lastError: 'Fix disabled — review only',
        });
        this.#log('system', 'Fix disabled — review only (stopping instead of author pass)');
      }
    } catch (err) {
      this.#set({
        running: false,
        phase: PHASES.error,
        turn: 'human',
        lastError: err instanceof Error ? err.message : String(err),
      });
      this.#log('error', this.state.lastError);
    } finally {
      this.#busy = false;
      if (this.state.running && this.state.phase === PHASES.review) {
        this.#timer = setTimeout(() => void this.#tick(), 250);
      }
    }
  }

  async #runReview() {
    const round = this.state.round + 1;
    if (round > this.state.maxRounds) {
      this.#set({
        running: false,
        phase: PHASES.error,
        turn: 'human',
        lastError: `Hit maxRounds (${this.state.maxRounds}) with threads still open`,
      });
      this.#log('error', this.state.lastError);
      return;
    }

    this.#set({ round, phase: PHASES.review, turn: 'reviewer', lastActivity: 'starting reviewer' });
    this.#log('review', `Round ${round}: ${this.state.reviewer} reviewer starting`);

    const repoName = this.config.repoName ?? path.basename(this.config.repoPath);
    const prompt = reviewPrompt({
      project: this.config.project,
      repoName,
      localReviewUrl: this.config.localReviewUrl,
      repoPath: this.config.repoPath,
      branch: this.state.branch,
      base: this.state.base,
      reviewerAuthor: this.#reviewerAuthor(),
      rules: this.state.rules ?? '',
    });

    const retries = Math.max(0, Number(this.config.reviewRetries ?? 1));
    let result = await runPhase(this.#phaseOpts('review', prompt));
    let attempt = 0;
    while (
      this.state.running
      && result.code !== 0
      && !result.aborted
      && attempt < retries
    ) {
      attempt += 1;
      this.#log('review', `Retry ${attempt}/${retries} after exit=${result.code} timedOut=${Boolean(result.timedOut)} silent=${Boolean(result.silentHang)}`);
      this.#set({ lastActivity: `retry ${attempt}/${retries}` });
      await sleep(1500 * attempt);
      if (!this.state.running) return;
      result = await runPhase(this.#phaseOpts('review', prompt));
    }

    this.#set({ lastLog: result.logPath, lastActivity: result.aborted ? 'aborted' : `exit ${result.code}` });
    this.#log('review', `Reviewer exited code=${result.code}`, { logPath: result.logPath });

    if (!this.state.running || result.aborted) {
      return;
    }

    if (result.code !== 0) {
      const why = result.timedOut
        ? 'timeout'
        : (result.silentHang ? 'silent hang' : `exit ${result.code}`);
      const hint = (result.tail || '').split('\n').filter(Boolean).slice(-3).join(' | ');
      this.#set({
        running: false,
        phase: PHASES.error,
        turn: 'human',
        lastError: `Reviewer failed (${why}). ${hint || 'See log.'}`,
      });
      this.#log('error', this.state.lastError, { logPath: result.logPath });
      return;
    }

    const stats = await this.lr.openThreadStats(this.config.project);
    this.#set({ openThreads: stats.open });

    // REVIEW ONLY: never advance to fix/author. Human owns any code changes.
    this.#set({ running: false, phase: PHASES.ready, turn: 'human' });
    if (stats.open === 0) {
      this.#log('ready', 'No open threads — your turn to publish / merge');
    } else {
      this.#log('ready', `${stats.open} open thread(s) — Fix disabled, review only`);
    }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export { PHASES };
