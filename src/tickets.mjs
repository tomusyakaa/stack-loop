import { execFileSync } from 'node:child_process';

const TICKET_RE = /\b((?:BI|AM|CE|BE)-\d+)\b/i;
const SLICE_RE = /\((\d+)\s*\/\s*(\d+)\)/;
/** Stacked branch: task/BI-5173-BE-2-gbp-performance-query → index 2 */
const BE_SLICE_RE = /(?:^|\/)(?:task\/)?(?:BI|AM|CE|BE)-\d+-BE-(\d+)(?:-|$)/i;
const WORK_BRANCH_RE = /^(task|fix|feature|chore)\//i;
const TRUNK_CANDIDATES = ['master', 'main', 'origin/master', 'origin/main'];
/** Ignore ancient local leftovers — keep the picker useful. */
const LOCAL_MAX_AGE_DAYS = 365;

function ghEnv() {
  const env = { ...process.env };
  if (!env.GH_TOKEN && env.GITHUB_TOKEN) env.GH_TOKEN = env.GITHUB_TOKEN;
  // Never block the UI on an interactive login prompt.
  env.GH_PROMPT_DISABLED = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  env.CI = env.CI || '1';
  return env;
}

function ghJson(args, repoPath, { timeout = 5_000 } = {}) {
  const out = execFileSync('gh', args, {
    cwd: repoPath,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: ghEnv(),
    timeout,
  });
  return JSON.parse(out || '[]');
}

function git(args, repoPath, opts = {}) {
  return execFileSync('git', args, {
    cwd: repoPath,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    timeout: opts.timeout ?? 30_000,
  }).trim();
}

function ticketFromPr(pr) {
  const fromTitle = pr.title?.match(TICKET_RE)?.[1];
  const fromHead = pr.headRefName?.match(TICKET_RE)?.[1];
  return (fromTitle || fromHead || '').toUpperCase() || null;
}

function sliceMeta(pr) {
  const m = pr.title?.match(SLICE_RE);
  return {
    index: m ? Number(m[1]) : null,
    total: m ? Number(m[2]) : null,
  };
}

function shortErr(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return msg
    .replace(/^Command failed:[^\n]*\n?/i, '')
    .replace(/Try authenticating with:.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200) || 'unknown error';
}

/**
 * Stable synthetic "PR number" for local-only slices (avoids colliding with real PRs).
 */
function stableLocalNumber(head) {
  let h = 2166136261;
  for (let i = 0; i < head.length; i++) {
    h ^= head.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return 800_000 + (Math.abs(h) % 199_999);
}

function detectTrunk(repoPath) {
  for (const ref of TRUNK_CANDIDATES) {
    try {
      git(['rev-parse', '--verify', ref], repoPath, { timeout: 5_000 });
      return ref.replace(/^origin\//, '');
    } catch {
      /* try next */
    }
  }
  return 'master';
}

function beIndexFromBranch(branch) {
  const m = branch.match(BE_SLICE_RE);
  return m ? Number(m[1]) : null;
}

function nameSimilarity(a, b) {
  const ta = a.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const tb = new Set(b.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  let n = 0;
  for (const t of ta) if (tb.has(t)) n += 1;
  return n;
}

function pickBestName(head, candidates) {
  return [...candidates].sort((a, b) => nameSimilarity(head, b) - nameSimilarity(head, a) || a.localeCompare(b))[0];
}

/**
 * Infer stack base from BE-N naming only (fast, no git ancestry walks).
 * BE-1 → trunk; BE-N → best-matching BE-(N-1) sibling (walk down if a middle slice is missing).
 */
function inferBase(head, siblings, trunk) {
  const idx = beIndexFromBranch(head);
  if (idx === 1) return trunk;
  if (idx != null && idx > 1) {
    for (let p = idx - 1; p >= 1; p -= 1) {
      const parents = siblings.filter((s) => beIndexFromBranch(s) === p);
      if (parents.length === 1) return parents[0];
      if (parents.length > 1) return pickBestName(head, parents);
    }
  }
  return trunk;
}

/**
 * Local + remote-tracking branches that look like ticket work.
 * Prefers local short names when both exist.
 */
function listTicketBranches(repoPath) {
  const out = git([
    'for-each-ref',
    '--format=%(refname)|%(committerdate:unix)|%(objectname:short)',
    'refs/heads',
    'refs/remotes/origin',
  ], repoPath, { timeout: 60_000 });

  const cutoff = Math.floor(Date.now() / 1000) - LOCAL_MAX_AGE_DAYS * 24 * 60 * 60;

  /** @type {Map<string, { head: string, ticket: string, updatedAt: string, sha: string }>} */
  const byHead = new Map();

  for (const line of out.split('\n')) {
    if (!line) continue;
    const [refname, unix, sha] = line.split('|');
    if (!refname) continue;
    if (refname === 'refs/remotes/origin/HEAD') continue;

    let head;
    if (refname.startsWith('refs/heads/')) {
      head = refname.slice('refs/heads/'.length);
    } else if (refname.startsWith('refs/remotes/origin/')) {
      head = refname.slice('refs/remotes/origin/'.length);
    } else {
      continue;
    }

    if (!TICKET_RE.test(head)) continue;
    if (!WORK_BRANCH_RE.test(head) && !BE_SLICE_RE.test(head)) continue;

    const ts = Number(unix) || 0;
    if (ts && ts < cutoff) continue;

    const ticket = head.match(TICKET_RE)?.[1]?.toUpperCase();
    if (!ticket) continue;

    const updatedAt = ts
      ? new Date(ts * 1000).toISOString()
      : new Date(0).toISOString();

    const existing = byHead.get(head);
    const isLocal = refname.startsWith('refs/heads/');
    if (!existing || isLocal) {
      byHead.set(head, { head, ticket, updatedAt, sha: sha || '' });
    }
  }

  return [...byHead.values()];
}

function buildTicketsFromSlices(byTicket) {
  return [...byTicket.entries()]
    .map(([id, slices]) => {
      const ordered = orderSlices(slices);
      return {
        id,
        sliceCount: ordered.length,
        slices: ordered,
        title: ordered[0]?.title?.replace(SLICE_RE, '').replace(TICKET_RE, '').replace(/^[:\s\-–—]+/, '').trim()
          || id,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

function listFromGh({ repoPath, repo, limit }) {
  const prs = ghJson([
    'pr', 'list',
    '--repo', repo,
    '--state', 'open',
    '--limit', String(limit),
    '--json', 'number,title,headRefName,baseRefName,isDraft,url,updatedAt',
  ], repoPath);

  /** @type {Map<string, any[]>} */
  const byTicket = new Map();

  for (const pr of prs) {
    const ticket = ticketFromPr(pr);
    if (!ticket) continue;
    const slice = sliceMeta(pr);
    const item = {
      number: pr.number,
      title: pr.title,
      head: pr.headRefName,
      base: pr.baseRefName,
      isDraft: pr.isDraft,
      url: pr.url,
      updatedAt: pr.updatedAt,
      sliceIndex: slice.index,
      sliceTotal: slice.total,
      label: slice.index != null
        ? `Slice ${slice.index}/${slice.total ?? '?'} · #${pr.number}`
        : `#${pr.number} · ${pr.headRefName}`,
      source: 'gh',
    };
    if (!byTicket.has(ticket)) byTicket.set(ticket, []);
    byTicket.get(ticket).push(item);
  }

  return {
    tickets: buildTicketsFromSlices(byTicket),
    fetchedAt: new Date().toISOString(),
    source: 'gh',
  };
}

function listFromLocalGit({ repoPath }) {
  const branches = listTicketBranches(repoPath);
  const trunk = detectTrunk(repoPath);

  /** @type {Map<string, string[]>} */
  const headsByTicket = new Map();
  for (const b of branches) {
    if (!headsByTicket.has(b.ticket)) headsByTicket.set(b.ticket, []);
    headsByTicket.get(b.ticket).push(b.head);
  }

  /** @type {Map<string, any[]>} */
  const byTicket = new Map();

  for (const b of branches) {
    const siblings = headsByTicket.get(b.ticket) ?? [b.head];
    const base = inferBase(b.head, siblings, trunk);
    const beIdx = beIndexFromBranch(b.head);
    const number = stableLocalNumber(b.head);
    const short = b.head.replace(/^task\//, '');
    const item = {
      number,
      title: short,
      head: b.head,
      base,
      isDraft: true,
      url: null,
      updatedAt: b.updatedAt,
      sliceIndex: beIdx,
      sliceTotal: null,
      label: beIdx != null
        ? `BE-${beIdx} · ${b.head}`
        : b.head,
      source: 'local-git',
    };
    if (!byTicket.has(b.ticket)) byTicket.set(b.ticket, []);
    byTicket.get(b.ticket).push(item);
  }

  // Fill sliceTotal within each ticket when BE-N present
  for (const slices of byTicket.values()) {
    const indexed = slices.filter((s) => s.sliceIndex != null);
    if (!indexed.length) continue;
    const max = Math.max(...indexed.map((s) => s.sliceIndex));
    for (const s of indexed) {
      s.sliceTotal = max;
      s.label = `BE-${s.sliceIndex}/${max} · ${s.head}`;
    }
  }

  return {
    tickets: buildTicketsFromSlices(byTicket),
    fetchedAt: new Date().toISOString(),
    source: 'local-git',
  };
}

/**
 * Build ordered stacks per ticket from open PRs on BrightLocal/Tools.
 * Prefer (n/m) in the title; fall back to base→head chain order.
 *
 * If `gh` fails (invalid keyring / Forbidden / offline), soft-falls back to
 * local git branches so the ticket/slice picker still works.
 */
export function listTicketsAndSlices({ repoPath, repo = 'BrightLocal/Tools', limit = 100 }) {
  try {
    return listFromGh({ repoPath, repo, limit });
  } catch (err) {
    const local = listFromLocalGit({ repoPath });
    return {
      ...local,
      warning: `gh unavailable, local only (${shortErr(err)})`,
    };
  }
}

function orderSlices(slices) {
  const withIndex = slices.every((s) => s.sliceIndex != null);
  if (withIndex) {
    return [...slices].sort((a, b) => a.sliceIndex - b.sliceIndex || String(a.head).localeCompare(String(b.head)));
  }

  // Mixed: BE-indexed first by index, then topological for the rest
  const indexed = slices.filter((s) => s.sliceIndex != null)
    .sort((a, b) => a.sliceIndex - b.sliceIndex || String(a.head).localeCompare(String(b.head)));
  const rest = slices.filter((s) => s.sliceIndex == null);

  // Topological-ish: parents (bases that aren't someone's head) first
  const heads = new Set(rest.map((s) => s.head));
  const byHead = new Map(rest.map((s) => [s.head, s]));
  const roots = rest.filter((s) => !heads.has(s.base));
  const ordered = [...indexed];
  const seen = new Set(indexed.map((s) => s.number));
  const queue = roots.length ? [...roots] : [...rest];

  while (queue.length) {
    const cur = queue.shift();
    if (seen.has(cur.number)) continue;
    seen.add(cur.number);
    ordered.push(cur);
    for (const child of rest) {
      if (child.base === cur.head && !seen.has(child.number)) queue.push(child);
    }
  }

  for (const s of rest) {
    if (!seen.has(s.number)) ordered.push(s);
  }

  void byHead;
  return ordered;
}

/**
 * Accept a GitHub PR URL (`…/pull/30156`) or bare/`#` number.
 * @returns {number|null}
 */
export function parsePrInput(input) {
  const s = String(input ?? '').trim();
  if (!s) return null;
  const fromUrl = s.match(/github\.com\/[^/\s]+\/[^/\s]+\/pull\/(\d+)/i);
  if (fromUrl) return Number(fromUrl[1]);
  const bare = s.match(/^#?(\d{1,7})$/);
  if (bare) return Number(bare[1]);
  return null;
}

function sliceFromGhPr(pr) {
  const meta = sliceMeta(pr);
  return {
    number: pr.number,
    title: pr.title,
    head: pr.headRefName,
    base: pr.baseRefName,
    isDraft: pr.isDraft === true,
    url: pr.url ?? null,
    updatedAt: pr.updatedAt ?? null,
    sliceIndex: meta.index,
    sliceTotal: meta.total,
    label: meta.index != null
      ? `Slice ${meta.index}/${meta.total ?? '?'} · #${pr.number}`
      : `#${pr.number} · ${pr.headRefName}`,
    source: 'gh-view',
  };
}

/**
 * Resolve one PR via `gh pr view` (works even when it's outside the open-list window).
 * @returns {{ ticket: string, slice: object }}
 */
export function fetchPrSlice({ repoPath, repo = 'BrightLocal/Tools', number }) {
  const n = Number(number);
  if (!Number.isFinite(n) || n < 1) {
    throw new Error(`invalid PR number: ${number}`);
  }
  let pr;
  try {
    pr = ghJson([
      'pr', 'view', String(n),
      '--repo', repo,
      '--json', 'number,title,headRefName,baseRefName,isDraft,url,updatedAt',
    ], repoPath, { timeout: 20_000 });
  } catch (err) {
    throw new Error(`gh pr view #${n} failed (${shortErr(err)})`);
  }
  if (!pr || typeof pr !== 'object' || pr.number == null) {
    throw new Error(`PR #${n} not found`);
  }
  const ticket = ticketFromPr(pr);
  if (!ticket) {
    throw new Error(`No ticket (BI-/AM-/CE-/BE-) in PR #${n} title or branch`);
  }
  return { ticket, slice: sliceFromGhPr(pr) };
}

/**
 * Resolve ticket + slice from a pasted PR URL / number.
 * @returns {{ ticket: string, number: number, slice: object }}
 */
export function resolvePrLink({ repoPath, repo = 'BrightLocal/Tools', input }) {
  const number = parsePrInput(input);
  if (!number) {
    throw new Error('Paste a GitHub PR URL or number (e.g. …/pull/30156 or 30156)');
  }
  const { ticket, slice } = fetchPrSlice({ repoPath, repo, number });
  return { ticket, number: slice.number, slice };
}

export function findSlice({ repoPath, ticket, number, repo = 'BrightLocal/Tools' }) {
  const ticketId = String(ticket).toUpperCase();
  const prNumber = Number(number);

  try {
    const { tickets } = listTicketsAndSlices({ repoPath, repo });
    const t = tickets.find((x) => x.id === ticketId);
    if (t) {
      const slice = t.slices.find((s) => s.number === prNumber);
      if (slice) return { ticket: t, slice };
    }
  } catch {
    /* fall through to gh pr view */
  }

  const resolved = fetchPrSlice({ repoPath, repo, number: prNumber });
  if (resolved.ticket !== ticketId) {
    throw new Error(
      `PR #${prNumber} belongs to ${resolved.ticket}, not ${ticketId}`,
    );
  }
  return {
    ticket: { id: resolved.ticket, slices: [resolved.slice], title: resolved.ticket },
    slice: resolved.slice,
  };
}
