import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { StackOrchestrator } from './orchestrator.mjs';
import { LocalReviewClient } from './local-review.mjs';

export class JobManager extends EventEmitter {
  constructor(config) {
    super();
    /** @type {Map<string, StackOrchestrator>} */
    this.jobs = new Map();
    this.config = config;
    this.#persistPath = path.join(config.stateDir, 'jobs.json');
    this.#dismissedPath = path.join(config.stateDir, 'dismissed.json');
    this.#dismissed = new Set(this.#loadDismissed());
    this.#persistTimer = null;
  }

  #persistPath;
  #dismissedPath;
  /** @type {Set<string>} */
  #dismissed;
  #persistTimer;

  list() {
    return [...this.jobs.values()]
      .map((j) => j.snapshot())
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  get(id) {
    return this.jobs.get(id) ?? null;
  }

  /**
   * Start reviews for a slice.
   * @param {object} selection
   * @param {{ replace?: boolean }} [opts] — `replace: true` (Re-run only) retires
   *   existing jobs for the requested reviewers and starts fresh. Default Start
   *   skips any reviewer that already has a non-dismissed job on this slice.
   * @returns {Promise<{
   *   created: object[],
   *   skipped: { reviewer: string, reason: string, jobId: string }[],
   *   jobs: object[],
   *   id: string|null,
   *   message: string|null,
   * }>}
   */
  async start(selection, { replace = false } = {}) {
    if (!selection?.ticket || selection?.number == null || selection?.number === '') {
      throw new Error('ticket and number required');
    }
    const reviewers = normalizeReviewers(selection.reviewers ?? selection.reviewer, this.config.defaultReviewer);
    const staggerMs = Math.max(0, Number(this.config.parallelStaggerMs ?? 2500));
    const rules = typeof selection.rules === 'string' ? selection.rules : '';
    const ticketId = String(selection.ticket).toUpperCase();
    const prNumber = Number(selection.number);
    if (!Number.isFinite(prNumber)) {
      throw new Error(`invalid PR number: ${selection.number}`);
    }

    /** @type {{ reviewer: string, reason: string, jobId: string }[]} */
    const skipped = [];
    /** @type {string[]} */
    const toCreate = [];

    if (replace) {
      // Re-run only: stop + dismiss + remove prior jobs for these reviewers.
      this.#retireReviewersForSlice(ticketId, prNumber, reviewers);
      toCreate.push(...reviewers);
    } else {
      for (const reviewer of reviewers) {
        const existing = this.#findJobForSliceReviewer(ticketId, prNumber, reviewer);
        if (existing) {
          skipped.push({
            reviewer,
            reason: 'already_exists',
            jobId: existing.id,
          });
        } else {
          toCreate.push(reviewer);
        }
      }
    }

    /** @type {{ orch: StackOrchestrator, reviewer: string, id: string }[]} */
    const launched = [];

    // Create job shells synchronously with slice identity so the UI can
    // navigate immediately — do not block the HTTP response on bootstrap/CLI.
    for (const reviewer of toCreate) {
      const id = randomUUID().slice(0, 8);
      const orch = new StackOrchestrator({
        ...this.config,
        jobId: id,
      });
      this.#wire(orch);
      // Identity only — leave running=false so orch.start() does not no-op.
      orch.applyMeta({
        id,
        ticketId,
        prNumber,
        reviewer,
        rules,
        phase: 'bootstrapping',
        turn: 'system',
        running: false,
        lastError: null,
        lastActivity: 'queued',
      });
      this.jobs.set(id, orch);
      launched.push({ orch, reviewer, id });
    }

    if (launched.length) {
      this.#schedulePersist();
      this.emit('state', { type: 'jobs', jobs: this.list() });
    }

    const created = launched.map(({ orch }) => orch.snapshot());
    const existingSnaps = skipped
      .map((s) => this.get(s.jobId)?.snapshot())
      .filter(Boolean);

    // Stagger actual bootstrap/review so CLI/API auth doesn't collide.
    // Always defer (even index 0) so sync gh/git inside orch.start cannot
    // block the HTTP response — the UI needs an immediate 200 + job ids.
    for (const [index, { orch, reviewer, id }] of launched.entries()) {
      const delay = staggerMs * index;
      setTimeout(() => {
        void orch.start({
          ...selection,
          ticket: ticketId,
          number: prNumber,
          jobId: id,
          reviewer,
          rules,
        });
      }, delay);
    }

    const message = skipped.length
      ? formatSkippedMessage(skipped, created.length)
      : null;

    return {
      created,
      skipped,
      jobs: [...created, ...existingSnaps],
      id: created[0]?.id ?? existingSnaps[0]?.id ?? null,
      message,
    };
  }

  /**
   * Re-start reviewers for an existing slice. Stops + replaces only the
   * requested reviewer(s) — the only path that retires slice+reviewer jobs.
   * @param {string} ticket
   * @param {number|string} number
   * @param {{ reviewer?: string, reviewers?: string[] }} [selection]
   *   When `reviewer` / `reviewers` is set, only those agents are retired and
   *   restarted; others on the slice stay untouched. When omitted, all current
   *   slice reviewers are re-run (legacy “Re-run all”).
   */
  async rerunSlice(ticket, number, selection = {}) {
    if (!ticket || number == null || number === '') {
      throw new Error('ticket and number required');
    }
    const ticketId = String(ticket).toUpperCase();
    const prNumber = Number(number);
    if (!Number.isFinite(prNumber)) {
      throw new Error(`invalid PR number: ${number}`);
    }

    const existing = this.listForSlice(ticketId, prNumber);
    const requested = selection.reviewers ?? selection.reviewer;
    const hasExplicit = requested != null
      && !(Array.isArray(requested) && requested.length === 0)
      && !(typeof requested === 'string' && requested.trim() === '');
    /** @type {string[]} */
    let reviewers;
    if (hasExplicit) {
      const raw = Array.isArray(requested) ? requested : [requested];
      reviewers = [...new Set(
        raw
          .map((r) => String(r ?? '').trim().toLowerCase())
          .filter((r) => ALLOWED.has(r)),
      )];
      if (!reviewers.length) {
        throw new Error('invalid reviewer — use cursor, claude, or codex');
      }
    } else {
      reviewers = normalizeReviewers(
        existing.map((j) => j.reviewer).filter(Boolean),
        this.config.defaultReviewer ?? 'cursor',
      );
    }

    // Prefer rules from a job we are actually re-running.
    const want = new Set(reviewers.map((r) => String(r).toLowerCase()));
    const withRules = existing.find((j) => (
      want.has(String(j.reviewer ?? '').toLowerCase())
      && typeof j.rules === 'string'
      && j.rules.trim()
    )) ?? existing.find((j) => typeof j.rules === 'string' && j.rules.trim());
    const rules = withRules?.rules
      ?? (typeof this.config.defaultRules === 'string' ? this.config.defaultRules : '')
      ?? '';

    return this.start({
      ticket: ticketId,
      number: prNumber,
      reviewers,
      rules,
    }, { replace: true });
  }

  stop(id) {
    const orch = this.jobs.get(id);
    if (!orch) return null;
    orch.stop();
    this.#schedulePersist();
    return orch.snapshot();
  }

  stopSlice(ticketId, prNumber) {
    const snaps = [];
    for (const orch of this.jobs.values()) {
      const s = orch.snapshot();
      if (sameSlice(s, ticketId, prNumber) && s.running) {
        orch.stop();
        snaps.push(orch.snapshot());
      }
    }
    this.#schedulePersist();
    this.emit('state', { type: 'jobs', jobs: this.list() });
    return snaps;
  }

  remove(id) {
    const orch = this.jobs.get(id);
    if (!orch) return false;
    const snap = orch.snapshot();
    if (snap.running) orch.stop();
    if (snap.project) this.#dismiss(snap.project);
    this.jobs.delete(id);
    this.#schedulePersist();
    this.emit('state', { type: 'jobs', jobs: this.list() });
    return true;
  }

  removeSlice(ticketId, prNumber) {
    const snaps = [...this.jobs.values()]
      .map((o) => o.snapshot())
      .filter((s) => sameSlice(s, ticketId, prNumber));
    for (const s of snaps) {
      if (s.project) this.#dismiss(s.project);
      this.remove(s.id);
    }
    return snaps.length;
  }

  clearAll() {
    const n = this.jobs.size;
    for (const orch of [...this.jobs.values()]) {
      const snap = orch.snapshot();
      // Always stop first so active reviewers (review/bootstrapping/running) are killed.
      orch.stop();
      if (snap.project) this.#dismiss(snap.project);
    }
    this.jobs.clear();
    this.#schedulePersist();
    this.emit('state', { type: 'jobs', jobs: this.list() });
    return n;
  }

  /** Forget Local Review projects so they are not re-adopted after restart. */
  dismissProjects(slugs) {
    for (const slug of slugs ?? []) this.#dismiss(slug);
  }

  listForSlice(ticketId, prNumber) {
    return this.list().filter((s) => sameSlice(s, ticketId, prNumber));
  }

  /**
   * Load saved jobs + adopt Local Review projects that already have findings.
   */
  async bootstrap() {
    this.#loadPersisted();
    await this.#adoptFromLocalReview();
    this.#dedupeKeepNewestPerReviewer();
    this.#schedulePersist();
    return this.list();
  }

  /**
   * Any non-dismissed job still in the map for this slice+reviewer counts as
   * "process already exists" (running, stopped, error, ready, bootstrapping…).
   */
  #findJobForSliceReviewer(ticketId, prNumber, reviewer) {
    const want = String(reviewer).toLowerCase();
    for (const orch of this.jobs.values()) {
      const s = orch.snapshot();
      if (!sameSlice(s, ticketId, prNumber)) continue;
      if (String(s.reviewer ?? '').toLowerCase() !== want) continue;
      return s;
    }
    return null;
  }

  /**
   * Stop/dismiss/remove existing jobs for the given reviewers on a slice.
   * Used by Re-run only — Start skips instead of retiring.
   */
  #retireReviewersForSlice(ticketId, prNumber, reviewers) {
    const want = new Set(reviewers.map((r) => String(r).toLowerCase()));
    const doomed = [...this.jobs.values()]
      .map((o) => o.snapshot())
      .filter((s) => sameSlice(s, ticketId, prNumber) && want.has(String(s.reviewer ?? '').toLowerCase()));
    for (const s of doomed) {
      this.remove(s.id);
    }
  }

  /**
   * After load/adopt: keep at most one job per (ticket, PR, reviewer) —
   * newest by createdAt wins; older shells are dismissed.
   */
  #dedupeKeepNewestPerReviewer() {
    /** @type {Map<string, { id: string, createdAt: string }>} */
    const best = new Map();
    /** @type {string[]} */
    const removeIds = [];
    for (const orch of this.jobs.values()) {
      const s = orch.snapshot();
      if (!s?.ticketId || s.prNumber == null || !s.reviewer) continue;
      const key = `${String(s.ticketId).toUpperCase()}:${Number(s.prNumber)}:${String(s.reviewer).toLowerCase()}`;
      const prev = best.get(key);
      const created = String(s.createdAt ?? '');
      if (!prev || created > prev.createdAt) {
        if (prev) removeIds.push(prev.id);
        best.set(key, { id: s.id, createdAt: created });
      } else {
        removeIds.push(s.id);
      }
    }
    for (const id of removeIds) this.remove(id);
  }

  #wire(orch) {
    orch.on('state', (snap) => {
      this.#schedulePersist();
      this.emit('state', { type: 'job', job: snap, jobs: this.list() });
    });
  }

  #loadPersisted() {
    if (!fs.existsSync(this.#persistPath)) return;
    let saved = [];
    try {
      saved = JSON.parse(fs.readFileSync(this.#persistPath, 'utf8'));
    } catch {
      return;
    }
    if (!Array.isArray(saved)) return;

    for (const snap of saved) {
      if (!snap?.id || this.jobs.has(snap.id)) continue;
      const orch = StackOrchestrator.fromSnapshot(this.config, {
        ...snap,
        // Never resume a running loop after process restart
        running: false,
        phase: snap.running
          ? (snap.phase === 'error' ? 'error' : 'stopped')
          : (snap.phase ?? 'stopped'),
        turn: 'human',
      });
      this.#wire(orch);
      this.jobs.set(snap.id, orch);
    }
  }

  async #adoptFromLocalReview() {
    const lr = new LocalReviewClient(this.config.localReviewUrl);
    let payload;
    try {
      payload = await lr.listProjects();
    } catch {
      return;
    }
    const projects = payload.projects ?? [];

    // Live jobs: ticket → PR → branches (for remapping fake/orphan PR slugs).
    /** @type {Map<string, { prNumber: number, branches: Set<string>, jobIds: string[] }[]>} */
    const liveByTicket = new Map();
    for (const snap of this.list()) {
      if (!snap?.ticketId || snap.prNumber == null) continue;
      const ticket = String(snap.ticketId).toUpperCase();
      const list = liveByTicket.get(ticket) ?? [];
      let row = list.find((r) => r.prNumber === Number(snap.prNumber));
      if (!row) {
        row = { prNumber: Number(snap.prNumber), branches: new Set(), jobIds: [] };
        list.push(row);
      }
      row.jobIds.push(snap.id);
      if (snap.branch) row.branches.add(String(snap.branch));
      liveByTicket.set(ticket, list);
    }

    for (const p of projects) {
      const slug = p.slug;
      if (!slug) continue;
      // Stack Loop slugs: BI-5173-pr-30122-aba6e8a8
      const m = String(slug).match(/^([A-Za-z]+-\d+)-pr-(\d+)-([a-f0-9]{6,12})$/i);
      if (!m) continue;
      const [, ticketIdRaw, prNumberRaw, jobId] = m;
      const ticketId = ticketIdRaw.toUpperCase();
      let prNumber = Number(prNumberRaw);

      // Orphan / dismissed slug with open threads: remap fake PR# to a live
      // job on the same ticket when the LR project branch matches.
      const unresolved = typeof p.unresolved === 'number' ? p.unresolved : 0;
      if (this.#dismissed.has(slug)) {
        if (unresolved <= 0) continue;
        try {
          const fp = await lr.projectFingerprints(slug);
          for (const b of fp.branches) {
            const rows = liveByTicket.get(ticketId) ?? [];
            const hit = rows.find((r) => r.branches.has(b));
            if (hit) {
              prNumber = hit.prNumber;
              // Undismiss so findings stay visible across restarts.
              this.#dismissed.delete(slug);
              break;
            }
          }
        } catch {
          continue;
        }
        // No live slice to attach to — skip (findings API still joins by SHA).
        const rows = liveByTicket.get(ticketId) ?? [];
        if (!rows.some((r) => r.prNumber === prNumber)) continue;
        // Bump openThreads on a matching live job; do not create a phantom job.
        const hit = rows.find((r) => r.prNumber === prNumber);
        if (hit?.jobIds?.length) {
          const orch = this.jobs.get(hit.jobIds[0]);
          if (orch) {
            const snap = orch.snapshot();
            const next = Math.max(Number(snap.openThreads) || 0, unresolved);
            if (next !== snap.openThreads) {
              orch.applyMeta({
                openThreads: next,
                lastActivity: `orphan LR ${slug}: ${unresolved} open`,
              });
            }
          }
        }
        continue;
      }

      if (this.jobs.has(jobId)) {
        const existing = this.jobs.get(jobId);
        const snap = existing.snapshot();
        if (!snap.project) {
          existing.applyMeta({
            project: slug,
            ticketId,
            prNumber,
            openThreads: typeof p.unresolved === 'number' ? p.unresolved : snap.openThreads,
            sliceLabel: p.title ?? snap.sliceLabel,
          });
        } else if (typeof p.unresolved === 'number' && snap.openThreads !== p.unresolved) {
          existing.applyMeta({ openThreads: p.unresolved });
        }
        continue;
      }

      // Never create a phantom job whose slug PR# is not a live GitHub PR for
      // this ticket when real slice jobs already exist — remap by branch or skip
      // (findings API still joins orphans by SHA/branch).
      const liveRows = liveByTicket.get(ticketId) ?? [];
      const prKnown = liveRows.some((r) => r.prNumber === prNumber);
      if (liveRows.length && !prKnown) {
        try {
          const fp = await lr.projectFingerprints(slug);
          const hit = liveRows.find((r) => fp.branches.some((b) => r.branches.has(b)));
          if (hit?.jobIds?.length && unresolved > 0) {
            const orch = this.jobs.get(hit.jobIds[0]);
            if (orch) {
              const snap = orch.snapshot();
              const next = Math.max(Number(snap.openThreads) || 0, unresolved);
              if (next !== snap.openThreads) {
                orch.applyMeta({
                  openThreads: next,
                  lastActivity: `orphan LR ${slug}: ${unresolved} open`,
                });
              }
            }
          }
        } catch {
          /* skip */
        }
        continue;
      }

      const orch = StackOrchestrator.fromSnapshot(this.config, {
        id: jobId,
        phase: (p.unresolved ?? 0) > 0 ? 'stopped' : 'ready',
        turn: 'human',
        round: 0,
        maxRounds: this.config.maxRounds ?? 8,
        reviewer: this.config.defaultReviewer ?? 'cursor',
        project: slug,
        ticketId,
        prNumber,
        sliceLabel: p.title ?? null,
        openThreads: typeof p.unresolved === 'number' ? p.unresolved : null,
        running: false,
        history: [
          {
            at: p.modified ?? new Date().toISOString(),
            kind: 'system',
            message: `Restored from Local Review (${p.unresolved ?? 0} open)`,
          },
        ],
        createdAt: p.modified ?? new Date().toISOString(),
        updatedAt: p.modified ?? new Date().toISOString(),
      });
      this.#wire(orch);
      this.jobs.set(jobId, orch);
    }
  }

  #schedulePersist() {
    if (this.#persistTimer) clearTimeout(this.#persistTimer);
    this.#persistTimer = setTimeout(() => this.#persist(), 200);
  }

  #persist() {
    this.#persistTimer = null;
    try {
      fs.mkdirSync(path.dirname(this.#persistPath), { recursive: true });
      fs.writeFileSync(this.#persistPath, JSON.stringify(this.list(), null, 2));
      fs.writeFileSync(this.#dismissedPath, JSON.stringify([...this.#dismissed], null, 2));
    } catch {
      /* ignore */
    }
  }

  #loadDismissed() {
    if (!fs.existsSync(this.#dismissedPath)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.#dismissedPath, 'utf8'));
      return Array.isArray(raw) ? raw.map(String) : [];
    } catch {
      return [];
    }
  }

  #dismiss(slug) {
    if (!slug) return;
    this.#dismissed.add(String(slug));
    try {
      fs.mkdirSync(path.dirname(this.#dismissedPath), { recursive: true });
      fs.writeFileSync(this.#dismissedPath, JSON.stringify([...this.#dismissed], null, 2));
    } catch {
      /* ignore */
    }
  }
}

const ALLOWED = new Set(['cursor', 'claude', 'codex']);

function normalizeReviewers(input, fallback = 'cursor') {
  const raw = Array.isArray(input) ? input : [input];
  const list = [...new Set(
    raw
      .map((r) => String(r ?? '').trim().toLowerCase())
      .filter((r) => ALLOWED.has(r)),
  )];
  if (!list.length) {
    const fb = String(fallback ?? 'cursor').toLowerCase();
    return [ALLOWED.has(fb) ? fb : 'cursor'];
  }
  return list;
}

function sameSlice(snap, ticketId, prNumber) {
  if (!snap?.ticketId || snap.prNumber == null) return false;
  return String(snap.ticketId).toUpperCase() === String(ticketId).toUpperCase()
    && Number(snap.prNumber) === Number(prNumber);
}

const REVIEWER_LABEL = { cursor: 'Cursor', claude: 'Claude', codex: 'Codex' };

function formatSkippedMessage(skipped, createdCount) {
  const names = skipped
    .map((s) => REVIEWER_LABEL[s.reviewer] ?? s.reviewer)
    .join(', ');
  if (createdCount === 0) {
    return `Already running: ${names} — use Re-run`;
  }
  return `Already running: ${names} — use Re-run (new reviews started)`;
}
