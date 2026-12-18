const $ = (id) => document.getElementById(id);

const DEFAULT_RULES = `programing good practice
alligned with https://brightlocal.atlassian.net/wiki/spaces/am/folder/4430856194/Backend
logic is correct`;

/** Browser-side last Rules text; preferred over /api/config on load. */
const DEFAULT_RULES_STORAGE_KEY = 'stack-loop.defaultRules';

const REVIEWER_LABEL = { cursor: 'Cursor', claude: 'Claude', codex: 'Codex' };

function readStoredDefaultRules() {
  try {
    const raw = localStorage.getItem(DEFAULT_RULES_STORAGE_KEY);
    return typeof raw === 'string' ? raw : null;
  } catch {
    return null;
  }
}

function writeStoredDefaultRules(text) {
  try {
    localStorage.setItem(DEFAULT_RULES_STORAGE_KEY, text);
  } catch {
    /* private mode / quota — ignore */
  }
}

/** Persist Rules as the default for next New review sessions (localStorage + config.json). */
function saveDefaultRules(text, { syncServer = true } = {}) {
  const rules = typeof text === 'string' ? text : '';
  writeStoredDefaultRules(rules);
  if (cfg && typeof cfg === 'object') cfg.defaultRules = rules;
  if (!syncServer) return;
  void fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultRules: rules }),
  }).catch(() => { /* offline / server restart — localStorage still holds it */ });
}

function currentRulesText() {
  return els.rules?.value ?? '';
}

const els = {
  navNew: $('navNew'),
  refresh: $('refresh'),
  clearAll: $('clearAll'),
  jobList: $('jobList'),
  controlPanel: $('controlPanel'),
  reviewPanel: $('reviewPanel'),
  lr: $('lr'),
  ticketFilter: $('ticketFilter'),
  ticketsWarning: $('ticketsWarning'),
  ticket: $('ticket'),
  slice: $('slice'),
  reviewer: $('reviewer'),
  sliceBlock: $('sliceBlock'),
  sliceMeta: $('sliceMeta'),
  rules: $('rules'),
  start: $('start'),
  startStatus: $('startStatus'),
  startError: $('startError'),
  prLink: $('prLink'),
  startFromPr: $('startFromPr'),
  prLinkError: $('prLinkError'),
  prLinkStatus: $('prLinkStatus'),
  activeTitle: $('activeTitle'),
  agentStatus: $('agentStatus'),
  stop: $('stop'),
  dismiss: $('dismiss'),
  meta: $('meta'),
  phase: $('phase'),
  turn: $('turn'),
  round: $('round'),
  open: $('open'),
  findingsCount: $('findingsCount'),
  error: $('error'),
  agentError: $('agentError'),
  ready: $('ready'),
  history: $('history'),
  findings: $('findings'),
  refreshFindings: $('refreshFindings'),
  lrProject: $('lrProject'),
  reviewerFilters: $('reviewerFilters'),
  selectOpen: $('selectOpen'),
  clearSelect: $('clearSelect'),
  copyFindings: $('copyFindings'),
  selectedCount: $('selectedCount'),
};

let cfg = {};
let tickets = [];
let ticketFilter = '';
/** @type {any[]} */
let jobList = [];
/** @type {'control' | string} view is control or slice:TICKET:NUMBER */
let view = 'control';
let findingsCache = { key: null, data: null };
/** Full findings payload per slice — keeps switching instant (stale-while-revalidate). */
/** @type {Map<string, { data: any, at: number }>} */
const findingsBySlice = new Map();
/** In-flight findings fetches keyed by slice. */
/** @type {Map<string, Promise<any|null>>} */
const findingsFetchInflight = new Map();
const FINDINGS_FRESH_MS = 25_000;
/** Worst open finding severity per slice key (`BI-5197:30156`). */
/** @type {Map<string, { open: number, worst: string|null }>} */
const sliceStatusCache = new Map();
/** @type {Set<string>} */
const sliceStatusFetching = new Set();
let findingsFilter = 'open';
/** @type {'all' | string} */
let reviewerFilter = 'all';
/** @type {Set<string>} */
let selectedFindingIds = new Set();
/** Reviewers currently being re-started (keeps that agent's button locked across SSE paints). */
/** @type {Set<string>} */
let rerunningReviewers = new Set();

function escapeHtml(s) {
  return String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/** Minimal markdown → HTML (fenced code, inline code, bold, lists, paragraphs). */
function renderMarkdown(src) {
  const text = String(src ?? '');
  const fences = [];
  let withFences = text.replace(/```([^\n`]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const i = fences.length;
    fences.push(
      `<pre class="md-code"><code class="language-${escapeHtml((lang || '').trim())}">${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`,
    );
    return `\u0000FENCE${i}\u0000`;
  });

  const lines = withFences.split('\n');
  const out = [];
  let listBuf = [];

  const flushList = () => {
    if (!listBuf.length) return;
    out.push(`<ul>${listBuf.map((li) => `<li>${inlineMd(li)}</li>`).join('')}</ul>`);
    listBuf = [];
  };

  const inlineMd = (s) => {
    let t = escapeHtml(s);
    t = t.replace(/`([^`]+)`/g, '<code class="md-inline">$1</code>');
    t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    t = t.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');
    return t;
  };

  let para = [];
  const flushPara = () => {
    if (!para.length) return;
    out.push(`<p>${inlineMd(para.join(' '))}</p>`);
    para = [];
  };

  for (const raw of lines) {
    const line = raw;
    if (/^\u0000FENCE\d+\u0000$/.test(line.trim())) {
      flushList();
      flushPara();
      const i = Number(line.trim().slice(6, -1));
      out.push(fences[i] ?? '');
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      flushPara();
      listBuf.push(line.replace(/^\s*[-*]\s+/, ''));
      continue;
    }
    if (/^\s*$/.test(line)) {
      flushList();
      flushPara();
      continue;
    }
    if (/^#{1,4}\s+/.test(line)) {
      flushList();
      flushPara();
      const level = line.match(/^(#{1,4})\s+/)[1].length;
      out.push(`<h${level + 2} class="md-h">${inlineMd(line.replace(/^#{1,4}\s+/, ''))}</h${level + 2}>`);
      continue;
    }
    flushList();
    para.push(line);
  }
  flushList();
  flushPara();

  return out.join('\n') || `<p>${inlineMd(withFences)}</p>`;
}

function selectedTicket() {
  return tickets.find((t) => t.id === els.ticket.value) ?? null;
}

function selectedSlice() {
  const t = selectedTicket();
  if (!t) return null;
  return t.slices.find((s) => s.number === Number(els.slice.value)) ?? null;
}

function selectedReviewers() {
  return [...els.reviewer.querySelectorAll('input[type="checkbox"]:checked')].map((el) => el.value);
}

function sliceKeyFromJob(j) {
  if (j?.ticketId && j?.prNumber != null) return `${j.ticketId}:${j.prNumber}`;
  return `job:${j.id}`;
}

function parseView() {
  if (view === 'control') return null;
  const m = String(view).match(/^slice:([^:]+):(\d+)$/);
  if (!m) return null;
  return { ticketId: m[1], prNumber: Number(m[2]), key: `${m[1]}:${m[2]}` };
}

function viewForSlice(ticketId, prNumber) {
  return `slice:${ticketId}:${prNumber}`;
}

/** Prefer the most informative job when several share a reviewer (legacy spam). */
function jobChipRank(j) {
  if (j?.running || j?.phase === 'running' || j?.phase === 'bootstrapping' || j?.phase === 'review') return 4;
  if (j?.phase === 'error') return 3;
  if (j?.phase === 'ready') return 2;
  if (j?.phase === 'stopped') return 1;
  return 0;
}

/** One representative job per reviewer for rail chips. */
function chipJobsForSlice(jobs) {
  /** @type {Map<string, any>} */
  const byRev = new Map();
  for (const j of jobs) {
    const rev = String(j.reviewer || '?').toLowerCase();
    const prev = byRev.get(rev);
    if (!prev) {
      byRev.set(rev, j);
      continue;
    }
    const rNew = jobChipRank(j);
    const rOld = jobChipRank(prev);
    if (rNew > rOld || (rNew === rOld && String(j.createdAt) > String(prev.createdAt))) {
      byRev.set(rev, j);
    }
  }
  return [...byRev.values()];
}

function groupBySlice(list) {
  /** @type {Map<string, any>} */
  const map = new Map();
  for (const j of list) {
    const key = sliceKeyFromJob(j);
    if (!map.has(key)) {
      map.set(key, {
        key,
        ticketId: j.ticketId ?? null,
        prNumber: j.prNumber ?? null,
        jobs: [],
        createdAt: j.createdAt,
      });
    }
    const g = map.get(key);
    g.jobs.push(j);
    if (String(j.createdAt) > String(g.createdAt)) g.createdAt = j.createdAt;
  }
  return [...map.values()]
    .map((g) => {
      const chips = chipJobsForSlice(g.jobs);
      const open = g.jobs.reduce((n, j) => n + (typeof j.openThreads === 'number' ? j.openThreads : 0), 0);
      const running = g.jobs.some((j) => j.running);
      const reviewers = [...new Set(g.jobs.map((j) => j.reviewer).filter(Boolean))];
      let phase = 'idle';
      if (running) phase = 'running';
      else if (g.jobs.some((j) => j.phase === 'error')) phase = 'error';
      else if (g.jobs.every((j) => j.phase === 'ready')) phase = 'ready';
      else if (g.jobs.some((j) => j.phase === 'stopped')) phase = 'stopped';
      else phase = g.jobs[0]?.phase ?? 'idle';
      const sample = g.jobs.find((j) => j.sliceLabel) ?? g.jobs.find((j) => j.branch) ?? g.jobs[0];
      return {
        ...g,
        open,
        running,
        reviewers,
        phase,
        chipJobs: chips,
        sliceLabel: sample?.sliceLabel ?? null,
        branch: sample?.branch ?? null,
      };
    })
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

function truncateMid(s, max = 34) {
  const t = String(s ?? '').trim();
  if (t.length <= max) return t;
  const keep = Math.max(8, Math.floor((max - 1) / 2));
  return `${t.slice(0, keep)}…${t.slice(-keep)}`;
}

/** Tickets API slice for a rail group, when still loaded. */
function ticketSliceForGroup(g) {
  if (!g?.ticketId || g.prNumber == null) return null;
  const t = tickets.find((x) => String(x.id).toUpperCase() === String(g.ticketId).toUpperCase());
  return t?.slices?.find((s) => Number(s.number) === Number(g.prNumber)) ?? null;
}

/** Primary rail title: `BI-5173 · Slice 3/7 · #30091`. */
function railPrimaryLabel(g) {
  const sample = g.jobs?.[0];
  if (!g.ticketId || g.prNumber == null) return sample?.id ?? g.key;

  const fromJob = g.sliceLabel || g.jobs?.find((j) => j.sliceLabel)?.sliceLabel;
  const fromApi = ticketSliceForGroup(g)?.label;
  const slicePart = fromJob || fromApi || null;

  if (slicePart) {
    let cleaned = String(slicePart).trim();
    const prefix = String(g.ticketId);
    if (cleaned.toUpperCase().startsWith(prefix.toUpperCase())) {
      cleaned = cleaned.slice(prefix.length).replace(/^\s*[·\-–—]\s*/, '').trim();
    }
    return cleaned ? `${g.ticketId} · ${cleaned}` : `${g.ticketId} · #${g.prNumber}`;
  }
  return `${g.ticketId} · #${g.prNumber}`;
}

/** Secondary rail line: truncated branch or short PR/slice title. */
function railSecondaryLabel(g) {
  const branch = g.branch || g.jobs?.find((j) => j.branch)?.branch;
  if (branch) return truncateMid(branch, 32);

  const s = ticketSliceForGroup(g);
  if (s?.head) return truncateMid(s.head, 32);
  if (s?.title) {
    const short = String(s.title)
      .replace(/\((?:\d+)\s*\/\s*(?:\d+)\)/g, '')
      .replace(/\b(?:BI|AM|CE|BE)-\d+\b/gi, '')
      .replace(/^[:\s\-–—]+/, '')
      .trim();
    if (short) return truncateMid(short, 32);
  }
  return null;
}

function jobsInView() {
  const v = parseView();
  if (!v) return [];
  return jobList.filter((j) => sliceKeyFromJob(j) === v.key);
}

function phaseDot(phase, running) {
  if (running || phase === 'running') return 'run';
  if (phase === 'ready') return 'ready';
  if (phase === 'error') return 'error';
  return '';
}

function showView(next) {
  view = next;
  const isControl = view === 'control';
  els.controlPanel.hidden = !isControl;
  els.reviewPanel.hidden = isControl;
  els.navNew.classList.toggle('active', isControl);
  if (isControl) {
    selectedFindingIds = new Set();
    updateSelectionUi();
  }
  renderJobs();
  if (!isControl) renderReview();
}

function updateSelectionUi() {
  const n = selectedFindingIds.size;
  if (els.selectedCount) els.selectedCount.textContent = `${n} selected`;
}

function renderJobs() {
  if (els.clearAll) els.clearAll.disabled = jobList.length === 0;
  const groups = groupBySlice(jobList);
  if (!groups.length) {
    els.jobList.innerHTML = `<li class="empty">None</li>`;
    return;
  }
  els.jobList.innerHTML = groups
    .map((g) => {
      const label = railPrimaryLabel(g);
      const detail = railSecondaryLabel(g);
      const viewId = g.ticketId && g.prNumber != null
        ? viewForSlice(g.ticketId, g.prNumber)
        : viewForSlice('job', g.jobs[0]?.id);
      const active = view === viewId ? 'active' : '';
      const statusKey = g.ticketId && g.prNumber != null ? `${g.ticketId}:${g.prNumber}` : null;
      const status = statusKey ? sliceStatusCache.get(statusKey) : null;
      const statusCls = railStatusClass(status, g.open);
      const chipSource = g.chipJobs ?? chipJobsForSlice(g.jobs);
      const chips = chipSource
        .map((j) => {
          const rev = String(j.reviewer || '').toLowerCase();
          const cls = phaseDot(j.phase, j.running);
          const busy = rerunningReviewers.has(rev);
          const canRerun = Boolean(g.ticketId && g.prNumber != null && rev);
          const rerunBtn = canRerun
            ? `<button type="button" class="chip-rerun" data-rerun-reviewer="${escapeHtml(rev)}" data-ticket="${escapeHtml(g.ticketId)}" data-number="${escapeHtml(String(g.prNumber))}" title="Re-run ${escapeHtml(REVIEWER_LABEL[rev] || rev)}" ${busy ? 'disabled' : ''}>${busy ? '…' : '↻'}</button>`
            : '';
          return `<span class="chip ${cls}">${escapeHtml(REVIEWER_LABEL[j.reviewer] || j.reviewer || '?')}${rerunBtn}</span>`;
        })
        .join('');
      const n = chipSource.length;
      const openCount = typeof status?.open === 'number' ? status.open : g.open;
      const stats = `${g.phase} · ${openCount} open · ${n} review${n === 1 ? '' : 's'}`;
      const sub = detail ? `${detail} · ${stats}` : stats;
      const tip = [label, detail, stats, status?.worst ? `worst: ${status.worst}` : null].filter(Boolean).join('\n');
      const running = g.running;
      const dotCls = running ? 'run' : statusCls;
      return `<li>
        <button type="button" class="group-btn ${active} ${statusCls}" data-slice-view="${escapeHtml(viewId)}" title="${escapeHtml(tip)}">
          <span class="title"><span class="dot ${dotCls}"></span>${escapeHtml(label)}</span>
          <span class="sub">${escapeHtml(sub)}</span>
          <span class="reviewers">${chips}</span>
        </button>
      </li>`;
    })
    .join('');
  void prefetchSliceStatuses(groups);
}

function renderAgentStatus(jobs, v) {
  if (!els.agentStatus) return;
  if (!v?.ticketId || v.prNumber == null) {
    els.agentStatus.innerHTML = '';
    return;
  }
  const chips = chipJobsForSlice(jobs);
  if (!chips.length) {
    els.agentStatus.innerHTML = '';
    return;
  }
  els.agentStatus.innerHTML = chips
    .map((j) => {
      const rev = String(j.reviewer || '').toLowerCase();
      const label = REVIEWER_LABEL[rev] || j.reviewer || '?';
      const cls = phaseDot(j.phase, j.running);
      const busy = rerunningReviewers.has(rev);
      const phaseLabel = busy ? 'Starting…' : (j.running ? (j.lastActivity || j.phase || 'running') : (j.phase || 'idle'));
      return `<div class="agent-row" data-reviewer="${escapeHtml(rev)}">
        <span class="agent-name">${escapeHtml(label)}</span>
        <span class="agent-phase ${cls}">${escapeHtml(phaseLabel)}</span>
        <button type="button" class="ghost tiny agent-rerun" data-rerun-reviewer="${escapeHtml(rev)}" ${busy ? 'disabled' : ''}>${busy ? 'Starting…' : 'Re-run'}</button>
      </div>`;
    })
    .join('');
}

/**
 * Retire + restart one reviewer on the current (or given) slice.
 * @param {string} reviewer
 * @param {{ ticketId?: string, prNumber?: number|string }} [slice]
 */
async function rerunReviewer(reviewer, slice) {
  const rev = String(reviewer || '').toLowerCase();
  if (!ALLOWED_UI_REVIEWERS.has(rev) || rerunningReviewers.has(rev)) return;

  const v = slice?.ticketId && slice?.prNumber != null
    ? { ticketId: slice.ticketId, prNumber: slice.prNumber }
    : parseView();
  if (!v?.ticketId || v.prNumber == null) return;

  rerunningReviewers.add(rev);
  if (els.agentError) {
    els.agentError.hidden = true;
    els.agentError.textContent = '';
  }
  renderAgentStatus(jobsInView(), parseView());
  renderJobs();

  try {
    const res = await fetch('/api/slice/rerun', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ticket: v.ticketId,
        number: v.prNumber,
        reviewer: rev,
      }),
    });
    let snap = {};
    try {
      snap = await res.json();
    } catch {
      snap = {};
    }
    if (!res.ok) {
      throw new Error(snap.error || `Re-run failed (HTTP ${res.status})`);
    }
    // Full list required: replace retires the old job id for this reviewer.
    const jobsRes = await fetch('/api/jobs').then((r) => r.json());
    jobList = jobsRes.jobs ?? jobList;
    if (Array.isArray(snap.jobs) && snap.jobs.length) {
      mergeJobs(snap.jobs);
    }
    view = viewForSlice(v.ticketId, v.prNumber);
    applyJobs(jobList);
    if (!jobsInView().length) {
      els.controlPanel.hidden = true;
      els.reviewPanel.hidden = false;
      els.navNew.classList.remove('active');
      els.activeTitle.textContent = `${v.ticketId} · #${v.prNumber}`;
      renderJobs();
      renderAgentStatus([], { ticketId: v.ticketId, prNumber: v.prNumber });
    } else {
      showView(view);
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (els.agentError) {
      els.agentError.hidden = false;
      els.agentError.textContent = `${REVIEWER_LABEL[rev] || rev}: ${msg}`;
    } else if (els.error) {
      els.error.hidden = false;
      els.error.textContent = `${REVIEWER_LABEL[rev] || rev}: ${msg}`;
    }
  } finally {
    rerunningReviewers.delete(rev);
    renderAgentStatus(jobsInView(), parseView());
    renderJobs();
  }
}

const ALLOWED_UI_REVIEWERS = new Set(['cursor', 'claude', 'codex']);

function parsePrLinkInput(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const fromUrl = s.match(/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)/i);
  if (fromUrl) return Number(fromUrl[1]);
  const bare = s.match(/^#?(\d{1,7})$/);
  if (bare) return Number(bare[1]);
  return null;
}

function updateStartEnabled() {
  const reviewers = selectedReviewers();
  const n = reviewers.length;
  const ok = Boolean(selectedSlice() && n);
  els.start.disabled = !ok;
  els.start.textContent = n > 1 ? `Start ${n} reviews` : 'Start review';
  if (els.startFromPr) {
    els.startFromPr.disabled = !(parsePrLinkInput(els.prLink?.value) && n);
  }
}

/**
 * Shared post-/api/start navigation for picker + PR-link flows.
 * @returns {Promise<boolean>} true when navigation happened
 */
async function applyStartResponse(snap, { ticketId, prNumber }) {
  const nextView = viewForSlice(ticketId, prNumber);
  const created = Array.isArray(snap.created) ? snap.created : [];
  const skipped = Array.isArray(snap.skipped) ? snap.skipped : [];
  const skipMsg = snap.message
    || (skipped.length
      ? `Already running: ${skipped.map((x) => REVIEWER_LABEL[x.reviewer] || x.reviewer).join(', ')} — use Re-run`
      : '');

  if (Array.isArray(snap.jobs) && snap.jobs.length) {
    mergeJobs(snap.jobs);
  } else {
    const jobsRes = await fetch('/api/jobs').then((r) => r.json());
    jobList = jobsRes.jobs ?? jobList;
  }

  if (!created.length && skipped.length) {
    view = nextView;
    applyJobs(jobList);
    showView(nextView);
    return { ok: true, skipMsg, allSkipped: true };
  }

  view = nextView;
  applyJobs(jobList);
  if (!jobsInView().length) {
    els.controlPanel.hidden = true;
    els.reviewPanel.hidden = false;
    els.navNew.classList.remove('active');
    els.activeTitle.textContent = `${ticketId} · #${prNumber}`;
    renderJobs();
  } else {
    showView(nextView);
  }
  return { ok: true, skipMsg, allSkipped: false, skipped };
}

function paintSliceMeta() {
  const s = selectedSlice();
  updateStartEnabled();
  if (!s) {
    els.sliceMeta.hidden = true;
    els.sliceMeta.textContent = '';
    return;
  }
  els.sliceMeta.hidden = false;
  els.sliceMeta.innerHTML = `${escapeHtml(s.title)} · <code>${escapeHtml(s.base)}</code> → <code>${escapeHtml(s.head)}</code>`;
}

function filteredTickets() {
  const q = ticketFilter.trim().toLowerCase();
  if (!q) return tickets;
  return tickets.filter((t) => {
    const hay = `${t.id} ${t.title}`.toLowerCase();
    return hay.includes(q) || t.id.replace(/^[a-z]+-/i, '').includes(q.replace(/^[a-z]+-/i, ''));
  });
}

function renderTicketOptions() {
  const prev = els.ticket.value;
  const list = filteredTickets();
  els.ticket.innerHTML = list.length
    ? list.map((t) => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.id)} (${t.sliceCount})</option>`).join('')
    : `<option value="">—</option>`;
  if (prev && list.some((t) => t.id === prev)) els.ticket.value = prev;
  else if (list.length === 1) els.ticket.value = list[0].id;
  fillSlices();
}

function fillSlices() {
  const t = selectedTicket();
  const prev = els.slice.value;
  if (!t) {
    els.slice.innerHTML = '<option value="">Select a ticket</option>';
    els.slice.disabled = true;
    paintSliceMeta();
    return;
  }
  if (!t.slices.length) {
    els.slice.innerHTML = '<option value="">No open slices for this ticket</option>';
    els.slice.disabled = true;
    paintSliceMeta();
    return;
  }
  els.slice.disabled = false;
  els.slice.innerHTML = t.slices
    .map((s) => `<option value="${s.number}">${escapeHtml(s.label)}</option>`)
    .join('');
  if (prev && t.slices.some((s) => String(s.number) === prev)) els.slice.value = prev;
  paintSliceMeta();
}

function severityOf(body) {
  const m = String(body || '').match(/severity\s*:\s*(\w+)/i);
  return m ? m[1].toLowerCase() : null;
}

function severityRank(sev) {
  const s = String(sev || '').toLowerCase();
  if (s === 'blocker') return 4;
  if (s === 'high') return 3;
  if (s === 'medium') return 2;
  if (s === 'low') return 1;
  return 0;
}

/** @param {any[]} findings */
function statusFromFindings(findings) {
  let open = 0;
  let worst = null;
  let worstRank = 0;
  for (const f of findings ?? []) {
    if (f?.resolved) continue;
    open += 1;
    const sev = severityOf(f.body);
    const rank = severityRank(sev);
    if (rank > worstRank) {
      worstRank = rank;
      worst = sev;
    }
  }
  return { open, worst };
}

/** @param {{ open?: number, worst?: string|null }|null|undefined} status */
function railStatusClass(status, fallbackOpen = 0) {
  const open = typeof status?.open === 'number' ? status.open : fallbackOpen;
  if (!open) return 'status-clean';
  const w = String(status?.worst || '').toLowerCase();
  if (w === 'blocker' || w === 'high') return 'status-must';
  if (w === 'medium' || w === 'low') return 'status-medium';
  // Open threads but severity unknown yet — treat as must until findings load.
  return 'status-must';
}

function rememberSliceStatus(ticketId, prNumber, findings) {
  if (!ticketId || prNumber == null) return null;
  const key = `${ticketId}:${prNumber}`;
  const next = statusFromFindings(findings);
  const prev = sliceStatusCache.get(key);
  sliceStatusCache.set(key, next);
  return !prev || prev.open !== next.open || prev.worst !== next.worst;
}

function storeFindings(ticketId, prNumber, data) {
  if (!ticketId || prNumber == null || !data) return;
  const key = `${ticketId}:${prNumber}`;
  findingsBySlice.set(key, { data, at: Date.now() });
  rememberSliceStatus(ticketId, prNumber, data.findings ?? []);
  if (view === viewForSlice(ticketId, prNumber)) {
    findingsCache = { key, data };
  }
}

function paintFindingsIfActive(ticketId, prNumber, data) {
  if (view !== viewForSlice(ticketId, prNumber) || !data) return;
  findingsCache = { key: `${ticketId}:${prNumber}`, data };
  renderFindings(data);
  if (typeof data.open === 'number') els.open.textContent = String(data.open);
  for (const p of data.projects ?? []) {
    const job = jobList.find((j) => j.id === p.jobId);
    if (job && typeof p.openThreads === 'number') job.openThreads = p.openThreads;
  }
  if (
    findingsFilter === 'open'
    && data.findings?.length
    && !data.findings.some((f) => !f.resolved)
  ) {
    findingsFilter = 'all';
    document.querySelectorAll('.filt').forEach((b) => {
      const on = b.dataset.filt === 'all';
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    renderFindings(data);
  }
}

async function fetchSliceFindings(ticketId, prNumber, { force = false } = {}) {
  const key = `${ticketId}:${prNumber}`;
  if (!force && findingsFetchInflight.has(key)) return findingsFetchInflight.get(key);
  const req = (async () => {
    try {
      const qs = new URLSearchParams({
        ticket: String(ticketId),
        number: String(prNumber),
      });
      if (force) qs.set('force', '1');
      const res = await fetch(`/api/slice/findings?${qs}`);
      if (!res.ok) return null;
      const data = await res.json();
      storeFindings(ticketId, prNumber, data);
      return data;
    } catch {
      return null;
    } finally {
      findingsFetchInflight.delete(key);
    }
  })();
  findingsFetchInflight.set(key, req);
  return req;
}

async function prefetchSliceStatuses(groups) {
  const targets = (groups ?? [])
    .filter((g) => g?.ticketId && g.prNumber != null)
    .map((g) => {
      const key = `${g.ticketId}:${g.prNumber}`;
      const cached = findingsBySlice.get(key);
      const status = sliceStatusCache.get(key);
      const fresh = cached && Date.now() - cached.at < FINDINGS_FRESH_MS;
      const openMismatch = status && typeof g.open === 'number' && status.open !== g.open;
      return {
        key,
        ticketId: g.ticketId,
        prNumber: g.prNumber,
        needsFetch: !fresh || openMismatch,
      };
    })
    .filter((t) => t.needsFetch);
  if (!targets.length) return;
  let changed = false;
  await Promise.all(targets.map(async ({ key, ticketId, prNumber }) => {
    if (sliceStatusFetching.has(key)) return;
    sliceStatusFetching.add(key);
    try {
      const before = sliceStatusCache.get(key);
      const data = await fetchSliceFindings(ticketId, prNumber);
      if (!data) return;
      const after = sliceStatusCache.get(key);
      if (!before || before.open !== after?.open || before.worst !== after?.worst) changed = true;
      paintFindingsIfActive(ticketId, prNumber, data);
    } finally {
      sliceStatusFetching.delete(key);
    }
  }));
  if (changed) renderJobs();
}

const FINDING_SECTIONS = [
  { key: 'wrong', re: /what\s+is\s+wrong/i, title: 'What is wrong' },
  { key: 'code', re: /^code$/i, title: 'Code' },
  { key: 'why', re: /why\s+it\s+matters/i, title: 'Why it matters' },
  { key: 'fix', re: /safe\s+fix\s+direction/i, title: 'Safe fix direction' },
];

function parseFindingSections(body) {
  const text = String(body ?? '').trim();
  if (!text) return { severity: null, sections: [], rest: '' };

  const sev = text.match(/^\*\*Severity:\s*([^*]+)\*\*/i)
    ?? text.match(/^Severity:\s*([A-Za-z]+)/im);
  const severity = sev ? sev[1].trim() : null;

  const markers = [];
  const headingRe = /(?:\*\*)?(What\s+is\s+wrong|Code|Why\s+it\s+matters|Safe\s+fix\s+direction)(?:\*\*)?\s*:/gi;
  let m;
  while ((m = headingRe.exec(text)) !== null) {
    const label = m[1].trim();
    const known = FINDING_SECTIONS.find((s) => s.re.test(label));
    markers.push({
      index: m.index,
      end: m.index + m[0].length,
      title: known?.title ?? label,
    });
  }

  if (!markers.length) {
    return {
      severity,
      sections: [],
      rest: text.replace(/^\*\*Severity:[^*]+\*\*\s*/i, '').replace(/^Severity:\s*\w+\s*/im, '').trim(),
    };
  }

  const sections = markers.map((mark, i) => {
    const next = markers[i + 1];
    const content = text.slice(mark.end, next ? next.index : text.length).trim();
    return { title: mark.title, content };
  });

  return { severity, sections, rest: '' };
}

function renderSnippet(snippet) {
  if (!snippet?.lines?.length) return '';
  const rows = snippet.lines
    .map((r) => `<div class="snip-line${r.focus ? ' focus' : ''}"><span class="n">${r.n}</span><code>${escapeHtml(r.text)}</code></div>`)
    .join('');
  return `<section class="finding-sec finding-code">
    <h3>Code</h3>
    <pre class="snip">${rows}</pre>
  </section>`;
}

function renderFindingBody(body, snippet) {
  const parsed = parseFindingSections(body);
  const snipHtml = renderSnippet(snippet);
  const hasCodeSection = parsed.sections.some((s) => /^code$/i.test(s.title));
  let insertedSnip = false;

  if (!parsed.sections.length) {
    const rest = snipHtml
      ? stripCodeSectionFromText(parsed.rest || body || '')
      : (parsed.rest || body || '');
    return `${snipHtml}<div class="md">${renderMarkdown(rest)}</div>`;
  }

  return parsed.sections
    .map((s) => {
      if (/^code$/i.test(s.title)) {
        // Prefer Local Review numbered snippet once; omit body's duplicate Code.
        if (snipHtml) {
          if (insertedSnip) return '';
          insertedSnip = true;
          return snipHtml;
        }
        return `<section class="finding-sec">
          <h3>Code</h3>
          <div class="md">${renderMarkdown(s.content)}</div>
        </section>`;
      }
      const block = `<section class="finding-sec">
        <h3>${escapeHtml(s.title)}</h3>
        <div class="md">${renderMarkdown(s.content)}</div>
      </section>`;
      // Only inject after What is wrong when there is no Code section to replace.
      if (!hasCodeSection && !insertedSnip && snipHtml && /what\s+is\s+wrong/i.test(s.title)) {
        insertedSnip = true;
        return block + snipHtml;
      }
      return block;
    })
    .join('') + (!insertedSnip ? snipHtml : '');
}

/** Drop a **Code:** / Code: block so a Local Review snippet is not duplicated. */
function stripCodeSectionFromText(text) {
  return String(text || '')
    .replace(
      /(?:\*\*)?Code(?:\*\*)?\s*:[\s\S]*?(?=(?:\*\*)?(?:What\s+is\s+wrong|Why\s+it\s+matters|Safe\s+fix\s+direction)(?:\*\*)?\s*:|$)/i,
      '',
    )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function bodyWithoutCodeSection(body) {
  const parsed = parseFindingSections(body);
  if (!parsed.sections.length) {
    return stripCodeSectionFromText(parsed.rest || body || '');
  }
  const parts = [];
  if (parsed.severity) {
    parts.push(`**Severity: ${parsed.severity}**`);
  }
  for (const s of parsed.sections) {
    if (/^code$/i.test(s.title)) continue;
    parts.push(`**${s.title}:**\n${s.content}`.trim());
  }
  return parts.join('\n\n').trim();
}

function fileHref(path, line) {
  if (!path || !cfg.repoPath) return null;
  const abs = `${cfg.repoPath.replace(/\/$/, '')}/${path}`;
  const loc = line != null ? `:${line}` : '';
  return `cursor://file${abs}${loc}`;
}

function renderReviewerFilters(data) {
  const reviewers = [...new Set((data?.findings ?? []).map((f) => f.reviewer).filter(Boolean))];
  if (reviewers.length <= 1) {
    els.reviewerFilters.innerHTML = '';
    reviewerFilter = 'all';
    return;
  }
  const buttons = [
    `<button type="button" class="tab rfilt ${reviewerFilter === 'all' ? 'active' : ''}" data-rev="all" role="tab" aria-selected="${reviewerFilter === 'all'}">All</button>`,
    ...reviewers.map((r) => `<button type="button" class="tab rfilt ${reviewerFilter === r ? 'active' : ''}" data-rev="${escapeHtml(r)}" role="tab" aria-selected="${reviewerFilter === r}">${escapeHtml(REVIEWER_LABEL[r] || r)}</button>`),
  ];
  els.reviewerFilters.innerHTML = buttons.join('');
}

function renderReview() {
  const v = parseView();
  const jobs = jobsInView();
  if (!v) {
    showView('control');
    return;
  }
  // Keep the review shell while jobs are bootstrapping / SSE catching up.
  if (!jobs.length) {
    els.activeTitle.textContent = v.ticketId && v.prNumber
      ? `${v.ticketId} · #${v.prNumber}`
      : v.key;
    renderAgentStatus([], v);
    els.stop.disabled = true;
    els.dismiss.disabled = false;
    els.phase.textContent = 'bootstrapping';
    els.turn.textContent = 'starting…';
    els.error.hidden = true;
    els.ready.hidden = true;
    els.meta.innerHTML = '';
    els.history.innerHTML = '';
    els.findings.innerHTML = `<li class="empty">Starting reviewers…</li>`;
    return;
  }

  els.activeTitle.textContent = v.ticketId && v.prNumber
    ? `${v.ticketId} · #${v.prNumber}`
    : v.key;

  const running = jobs.some((j) => j.running);
  renderAgentStatus(jobs, v);
  els.stop.disabled = !running;
  els.dismiss.disabled = running;

  const reviewers = jobs.map((j) => REVIEWER_LABEL[j.reviewer] || j.reviewer).join(', ');
  const sample = jobs.find((j) => j.branch) ?? jobs[0];
  const openSum = jobs.reduce((n, j) => n + (typeof j.openThreads === 'number' ? j.openThreads : 0), 0);
  const phases = jobs.map((j) => `${REVIEWER_LABEL[j.reviewer] || j.reviewer}: ${j.phase}`).join(' · ');

  els.meta.innerHTML = [
    ['Slice', sample.sliceLabel ?? '—'],
    ['Reviewers', reviewers],
    ['Range', sample.branch && sample.base ? `${sample.base} → ${sample.branch}` : '—'],
    ['PR', sample.prUrl ? `<a href="${escapeHtml(sample.prUrl)}" target="_blank">#${sample.prNumber}</a>` : (sample.prNumber ? `#${sample.prNumber}` : '—')],
    ['Jobs', jobs.map((j) => `${j.id}/${j.reviewer}`).join(', ')],
  ]
    .map(([k, val]) => `<dt>${k}</dt><dd>${typeof val === 'string' && val.startsWith('<a') ? val : escapeHtml(val)}</dd>`)
    .join('');

  els.phase.textContent = phases;
  const activity = jobs.map((j) => j.lastActivity).filter(Boolean).slice(0, 2).join(' · ');
  els.turn.textContent = running ? (activity || 'running') : 'human';
  els.round.textContent = String(Math.max(...jobs.map((j) => j.round ?? 0)));
  els.open.textContent = String(openSum);

  const err = jobs.map((j) => j.lastError).filter(Boolean).join(' | ');
  els.error.hidden = !err;
  els.error.textContent = err;
  els.ready.hidden = !jobs.every((j) => j.phase === 'ready');

  const withProject = jobs.find((j) => j.project);
  const projectUrl = withProject
    ? `${cfg.localReviewUrl}/${withProject.project}`
    : (cfg.localReviewUrl ?? 'http://127.0.0.1:5622/');
  if (els.lr) els.lr.href = projectUrl;
  els.lrProject.href = projectUrl;

  els.history.innerHTML = jobs
    .flatMap((j) => (j.history ?? []).map((h) => ({ ...h, reviewer: j.reviewer })))
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, 80)
    .map((h) => `<li><span class="kind">${escapeHtml(h.kind)}</span><div><b>${escapeHtml(REVIEWER_LABEL[h.reviewer] || h.reviewer || '')}</b> ${escapeHtml(h.message)}</div></li>`)
    .join('');

  // Instant paint from cache; background refresh only when stale.
  void loadSliceFindings(v.ticketId, v.prNumber, { soft: true });
}

function renderFindings(data) {
  if (!data || !data.findings?.length) {
    const running = jobsInView().some((j) => j.running);
    const emptyMsg = running
      ? 'No findings yet — review still running. Wait or press ↻.'
      : 'No findings — reviewers finished clean (nothing posted). Re-run for another pass, or press ↻.';
    els.findings.innerHTML = `<li class="empty">${emptyMsg}</li>`;
    els.findingsCount.textContent = '';
    renderReviewerFilters(data);
    return;
  }

  renderReviewerFilters(data);

  let list = data.findings;
  if (reviewerFilter !== 'all') {
    list = list.filter((f) => f.reviewer === reviewerFilter);
  }
  const open = list.filter((f) => !f.resolved);
  const shown = findingsFilter === 'open' ? open : list;
  const openAll = data.findings.filter((f) => !f.resolved).length;
  els.findingsCount.textContent = `${openAll} open · ${data.findings.length} total`;

  if (!shown.length) {
    els.findings.innerHTML = `<li class="empty">No findings for this filter.</li>`;
    return;
  }

  els.findings.innerHTML = shown
    .map((f) => {
      const id = String(f.id ?? '');
      const sev = severityOf(f.body);
      const loc = [f.path, f.line != null ? `:${f.line}` : ''].join('');
      const href = fileHref(f.path, f.line);
      const locHtml = href
        ? `<a class="file" href="${escapeHtml(href)}">${escapeHtml(loc || 'file')}</a>`
        : escapeHtml(loc || '');
      const cardClass = [
        f.resolved ? 'resolved' : 'open',
        sev ? `sev-card-${sev}` : '',
      ].filter(Boolean).join(' ');
      const rev = f.reviewer ? `<span class="rev-chip">${escapeHtml(REVIEWER_LABEL[f.reviewer] || f.reviewer)}</span>` : '';
      const checked = id && selectedFindingIds.has(id) ? 'checked' : '';
      return `<li class="${cardClass}" data-finding-id="${escapeHtml(id)}">
        <input class="pick" type="checkbox" ${checked} ${id ? '' : 'disabled'} data-finding-id="${escapeHtml(id)}" aria-label="Select finding" />
        <div class="finding-main">
          <div class="head">
            ${sev ? `<span class="sev sev-${escapeHtml(sev)}">${escapeHtml(sev)}</span>` : ''}
            <span class="badge ${f.resolved ? 'badge-resolved' : 'badge-open'}">${f.resolved ? 'resolved' : 'open'}</span>
            ${rev}
            <span>${escapeHtml(f.author || '')}</span>
            <span>${escapeHtml(f.commit || '')}</span>
            ${locHtml}
          </div>
          <div class="body">${renderFindingBody(f.body || '', f.snippet)}</div>
        </div>
      </li>`;
    })
    .join('');
  updateSelectionUi();
}

/**
 * @param {string} ticketId
 * @param {number|string} prNumber
 * @param {{ soft?: boolean, force?: boolean }} [opts]
 *   soft — paint cache immediately; skip network if still fresh
 *   force — bypass client + server cache (↻ button)
 */
async function loadSliceFindings(ticketId, prNumber, { soft = false, force = false } = {}) {
  const key = `${ticketId}:${prNumber}`;
  const cached = findingsBySlice.get(key);
  const active = () => view === viewForSlice(ticketId, prNumber);

  if (cached && active()) {
    paintFindingsIfActive(ticketId, prNumber, cached.data);
  } else if (!cached && active()) {
    els.findings.innerHTML = `<li class="empty">Loading findings…</li>`;
    els.findingsCount.textContent = '';
  }

  const fresh = cached && !force && Date.now() - cached.at < FINDINGS_FRESH_MS;
  if (soft && fresh) return;

  const before = sliceStatusCache.get(key);
  const data = await fetchSliceFindings(ticketId, prNumber, { force });
  if (!data) {
    if (!cached && active()) renderFindings(null);
    return;
  }
  paintFindingsIfActive(ticketId, prNumber, data);
  const after = sliceStatusCache.get(key);
  if (!before || before.open !== after?.open || before.worst !== after?.worst) {
    renderJobs();
  }
}

function applyJobs(list, { preferFindings = false } = {}) {
  jobList = list ?? [];
  if (preferFindings && view === 'control') {
    const groups = groupBySlice(jobList);
    const pick = groups.find((g) => g.open > 0) ?? groups[0];
    if (pick?.ticketId && pick.prNumber != null) {
      showView(viewForSlice(pick.ticketId, pick.prNumber));
      return;
    }
  }
  if (view === 'control') {
    els.controlPanel.hidden = false;
    els.reviewPanel.hidden = true;
    els.navNew.classList.add('active');
  } else {
    els.controlPanel.hidden = true;
    els.reviewPanel.hidden = false;
    els.navNew.classList.remove('active');
    renderReview();
  }
  renderJobs();
}

els.navNew.addEventListener('click', () => showView('control'));

els.jobList.addEventListener('click', (ev) => {
  const rerunBtn = ev.target.closest('button[data-rerun-reviewer]');
  if (rerunBtn) {
    ev.preventDefault();
    ev.stopPropagation();
    void rerunReviewer(rerunBtn.dataset.rerunReviewer, {
      ticketId: rerunBtn.dataset.ticket,
      prNumber: rerunBtn.dataset.number,
    });
    return;
  }
  const btn = ev.target.closest('button[data-slice-view]');
  if (!btn) return;
  showView(btn.dataset.sliceView);
});

els.agentStatus?.addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-rerun-reviewer]');
  if (!btn) return;
  void rerunReviewer(btn.dataset.rerunReviewer);
});

els.ticketFilter.addEventListener('input', () => {
  ticketFilter = els.ticketFilter.value;
  renderTicketOptions();
});

els.ticket.addEventListener('change', fillSlices);
els.slice.addEventListener('change', paintSliceMeta);
els.reviewer.addEventListener('change', updateStartEnabled);
els.refresh.addEventListener('click', () => void loadTickets());
els.clearAll?.addEventListener('click', async () => {
  if (!jobList.length) return;
  const n = jobList.length;
  if (!confirm(`Stop and remove ${n} review${n === 1 ? '' : 's'}?`)) return;
  const res = await fetch('/api/jobs', { method: 'DELETE' });
  const data = await res.json().catch(() => ({}));
  applyJobs(data.jobs ?? []);
  showView('control');
});
els.refreshFindings.addEventListener('click', () => {
  const v = parseView();
  if (v) void loadSliceFindings(v.ticketId, v.prNumber, { force: true });
});

document.querySelectorAll('.filt').forEach((btn) => {
  btn.addEventListener('click', () => {
    findingsFilter = btn.dataset.filt || 'open';
    document.querySelectorAll('.filt').forEach((b) => {
      const on = b === btn;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    if (findingsCache.data) renderFindings(findingsCache.data);
  });
});

els.reviewerFilters.addEventListener('click', (ev) => {
  const btn = ev.target.closest('button[data-rev]');
  if (!btn) return;
  reviewerFilter = btn.dataset.rev || 'all';
  if (findingsCache.data) renderFindings(findingsCache.data);
});

els.findings.addEventListener('change', (ev) => {
  const box = ev.target.closest('input.pick[data-finding-id]');
  if (!box) return;
  const id = box.dataset.findingId;
  if (!id) return;
  if (box.checked) selectedFindingIds.add(id);
  else selectedFindingIds.delete(id);
  updateSelectionUi();
});

els.selectOpen?.addEventListener('click', () => {
  const data = findingsCache.data;
  if (!data?.findings) return;
  for (const f of data.findings) {
    if (!f.resolved && f.id) selectedFindingIds.add(String(f.id));
  }
  if (findingsCache.data) renderFindings(findingsCache.data);
});

els.clearSelect?.addEventListener('click', () => {
  selectedFindingIds = new Set();
  if (findingsCache.data) renderFindings(findingsCache.data);
  else updateSelectionUi();
});

function visibleFindings(data) {
  if (!data?.findings?.length) return [];
  let list = data.findings;
  if (reviewerFilter !== 'all') {
    list = list.filter((f) => f.reviewer === reviewerFilter);
  }
  if (findingsFilter === 'open') {
    list = list.filter((f) => !f.resolved);
  }
  return list;
}

function findingsToMarkdown(list) {
  if (!list.length) return '';
  return list.map((f, i) => {
    const loc = [f.path, f.line != null ? `:${f.line}` : ''].join('');
    const sev = severityOf(f.body);
    const rev = REVIEWER_LABEL[f.reviewer] || f.reviewer || f.author || '—';
    const hasSnippet = Boolean(f.snippet?.text || f.snippet?.lines?.length);
    const snipText = f.snippet?.text
      || (f.snippet?.lines || []).map((r) => `${String(r.n).padStart(4, ' ')} | ${r.text}`).join('\n');
    // One Code window only: prefer Local Review snippet; strip body's duplicate Code.
    const snip = hasSnippet && snipText
      ? `\n**Code:**\n\`\`\`\n${snipText}\n\`\`\`\n`
      : '';
    const body = hasSnippet
      ? bodyWithoutCodeSection(f.body)
      : (f.body || '').trim();
    const status = f.resolved ? 'resolved' : 'open';
    return `## ${i + 1}. ${loc || 'finding'} (${status}${sev ? `, ${sev}` : ''})
- reviewer: ${rev}
- commit: ${f.commit || '—'}
${snip}
${body}
`;
  }).join('\n---\n\n');
}

els.copyFindings?.addEventListener('click', async () => {
  const data = findingsCache.data;
  let list = visibleFindings(data);
  if (selectedFindingIds.size) {
    const picked = list.filter((f) => f.id && selectedFindingIds.has(String(f.id)));
    if (picked.length) list = picked;
  }
  if (!list.length) {
    els.copyFindings.textContent = 'Nothing to copy';
    setTimeout(() => { els.copyFindings.textContent = 'Copy findings'; }, 1200);
    return;
  }
  const md = findingsToMarkdown(list);
  try {
    await navigator.clipboard.writeText(md);
    els.copyFindings.textContent = `Copied ${list.length}`;
  } catch {
    // fallback for non-secure contexts
    const ta = document.createElement('textarea');
    ta.value = md;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      els.copyFindings.textContent = `Copied ${list.length}`;
    } catch {
      els.copyFindings.textContent = 'Copy failed';
    }
    ta.remove();
  }
  setTimeout(() => { els.copyFindings.textContent = 'Copy findings'; }, 1500);
});

function mergeJobs(incoming) {
  if (!Array.isArray(incoming) || !incoming.length) return;
  const byId = new Map(jobList.map((j) => [j.id, j]));
  for (const j of incoming) {
    if (j?.id) byId.set(j.id, j);
  }
  jobList = [...byId.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

els.start.addEventListener('click', async () => {
  const s = selectedSlice();
  const t = selectedTicket();
  const reviewers = selectedReviewers();
  if (!s || !t || !reviewers.length) return;

  const ticketId = String(t.id).toUpperCase();
  const prNumber = Number(s.number);
  const rules = currentRulesText();
  saveDefaultRules(rules);

  els.start.disabled = true;
  if (els.startError) {
    els.startError.hidden = true;
    els.startError.textContent = '';
  }
  if (els.startStatus) {
    els.startStatus.hidden = false;
    els.startStatus.textContent = `Starting ${reviewers.length} review${reviewers.length === 1 ? '' : 's'}…`;
  }

  try {
    const res = await fetch('/api/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ticket: ticketId,
        number: prNumber,
        reviewers,
        rules,
      }),
    });
    let snap = {};
    try {
      snap = await res.json();
    } catch {
      snap = {};
    }
    if (!res.ok) {
      throw new Error(snap.error || `Start failed (HTTP ${res.status})`);
    }

    const result = await applyStartResponse(snap, { ticketId, prNumber });
    if (result.allSkipped) {
      if (els.startError) {
        els.startError.hidden = false;
        els.startError.textContent = result.skipMsg;
      }
      if (els.error) {
        els.error.hidden = false;
        els.error.textContent = result.skipMsg;
      }
      if (els.startStatus) {
        els.startStatus.hidden = false;
        els.startStatus.textContent = result.skipMsg;
      }
      return;
    }

    if (result.skipped?.length) {
      if (els.error) {
        els.error.hidden = false;
        els.error.textContent = result.skipMsg;
      }
      if (els.startStatus) {
        els.startStatus.hidden = false;
        els.startStatus.textContent = result.skipMsg;
      }
    } else if (els.startStatus) {
      els.startStatus.hidden = true;
      els.startStatus.textContent = '';
    }
  } catch (err) {
    if (els.startError) {
      els.startError.hidden = false;
      els.startError.textContent = err instanceof Error ? err.message : String(err);
    }
    if (els.startStatus) {
      els.startStatus.hidden = true;
      els.startStatus.textContent = '';
    }
  } finally {
    updateStartEnabled();
  }
});

async function startFromPrLink() {
  const reviewers = selectedReviewers();
  const prUrl = String(els.prLink?.value ?? '').trim();
  if (!parsePrLinkInput(prUrl) || !reviewers.length) return;

  const rules = currentRulesText() || cfg.defaultRules || DEFAULT_RULES;
  saveDefaultRules(rules);

  if (els.startFromPr) els.startFromPr.disabled = true;
  if (els.prLinkError) {
    els.prLinkError.hidden = true;
    els.prLinkError.textContent = '';
  }
  if (els.prLinkStatus) {
    els.prLinkStatus.hidden = false;
    els.prLinkStatus.textContent = `Resolving PR and starting ${reviewers.length} review${reviewers.length === 1 ? '' : 's'}…`;
  }

  try {
    const res = await fetch('/api/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prUrl,
        reviewers,
        rules,
      }),
    });
    let snap = {};
    try {
      snap = await res.json();
    } catch {
      snap = {};
    }
    if (!res.ok) {
      throw new Error(snap.error || `Start failed (HTTP ${res.status})`);
    }

    const ticketId = String(snap.ticket || '').toUpperCase();
    const prNumber = Number(snap.number);
    if (!ticketId || !Number.isFinite(prNumber)) {
      throw new Error('Server did not return ticket/PR for that link');
    }

    const result = await applyStartResponse(snap, { ticketId, prNumber });
    if (result.allSkipped) {
      if (els.prLinkError) {
        els.prLinkError.hidden = false;
        els.prLinkError.textContent = result.skipMsg;
      }
      if (els.error) {
        els.error.hidden = false;
        els.error.textContent = result.skipMsg;
      }
    } else if (els.prLinkStatus) {
      els.prLinkStatus.hidden = true;
      els.prLinkStatus.textContent = '';
    }
  } catch (err) {
    if (els.prLinkError) {
      els.prLinkError.hidden = false;
      els.prLinkError.textContent = err instanceof Error ? err.message : String(err);
    }
    if (els.prLinkStatus) {
      els.prLinkStatus.hidden = true;
      els.prLinkStatus.textContent = '';
    }
  } finally {
    updateStartEnabled();
  }
}

els.startFromPr?.addEventListener('click', () => void startFromPrLink());
els.prLink?.addEventListener('input', () => updateStartEnabled());
els.prLink?.addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') {
    ev.preventDefault();
    void startFromPrLink();
  }
});

els.stop.addEventListener('click', async () => {
  const v = parseView();
  if (!v) return;
  await fetch('/api/slice/stop', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket: v.ticketId, number: v.prNumber }),
  });
});

els.dismiss.addEventListener('click', async () => {
  const v = parseView();
  if (!v) return;
  await fetch('/api/slice', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ticket: v.ticketId, number: v.prNumber }),
  });
  showView('control');
  const jobsRes = await fetch('/api/jobs').then((r) => r.json());
  applyJobs(jobsRes.jobs);
});

async function loadTickets() {
  const res = await fetch('/api/tickets');
  if (!res.ok) {
    if (els.ticketsWarning) {
      els.ticketsWarning.hidden = false;
      els.ticketsWarning.textContent = `Tickets unavailable (HTTP ${res.status})`;
    }
    return;
  }
  const data = await res.json();
  tickets = data.tickets ?? [];
  if (els.ticketsWarning) {
    if (data.warning) {
      els.ticketsWarning.hidden = false;
      els.ticketsWarning.textContent = data.warning;
    } else {
      els.ticketsWarning.hidden = true;
      els.ticketsWarning.textContent = '';
    }
  }
  renderTicketOptions();
}

cfg = await fetch('/api/config').then((r) => r.json());
if (els.lr) els.lr.href = cfg.localReviewUrl ?? 'http://127.0.0.1:5622/';
if (cfg.defaultReviewer) {
  els.reviewer.querySelectorAll('input[type="checkbox"]').forEach((el) => {
    el.checked = el.value === cfg.defaultReviewer;
  });
}
// Prefer last Rules the user set (localStorage) over config.json / built-in fallback.
const storedRules = readStoredDefaultRules();
els.rules.value = storedRules ?? cfg.defaultRules ?? DEFAULT_RULES;
els.rules?.addEventListener('blur', () => {
  saveDefaultRules(currentRulesText());
});
els.rules?.addEventListener('change', () => {
  saveDefaultRules(currentRulesText());
});
updateStartEnabled();

await loadTickets();
applyJobs((await fetch('/api/jobs').then((r) => r.json())).jobs, { preferFindings: true });

const es = new EventSource('/api/events');
es.onmessage = (ev) => {
  try {
    const msg = JSON.parse(ev.data);
    const list = msg.jobs ?? null;
    if (!list) return;
    jobList = list;
    const v = parseView();
    // Do not bounce to control on a transient empty match (bootstrap race).
    // Only leave the review view when the slice was explicitly dismissed.
    renderJobs();
    if (view !== 'control') {
      if (jobsInView().length) renderReview();
      else {
        els.controlPanel.hidden = true;
        els.reviewPanel.hidden = false;
        els.navNew.classList.remove('active');
        if (v) els.activeTitle.textContent = `${v.ticketId} · #${v.prNumber}`;
      }
    }
  } catch {
    /* ignore */
  }
};
es.onerror = () => {
  if (els.startError && view === 'control' && els.startError.hidden) {
    els.startError.hidden = false;
    els.startError.textContent = 'Lost connection to Stack Loop server (is it running on :5630?)';
  }
};

setInterval(() => {
  const v = parseView();
  if (!v) return;
  const jobs = jobsInView();
  // Poll only while a review is still running; otherwise cache + soft refresh on switch is enough.
  if (jobs.some((j) => j.running)) {
    void loadSliceFindings(v.ticketId, v.prNumber, { soft: true });
  }
}, 12_000);
