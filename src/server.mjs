import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listTicketsAndSlices } from './tickets.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, '..', 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

export function createServer({ jobs, fixes, config, configPath = null }) {
  const clients = new Set();
  /** Short TTL cache so switching slices / rail prefetch does not re-scan Local Review every time. */
  /** @type {Map<string, { at: number, payload: any }>} */
  const sliceFindingsCache = new Map();
  const SLICE_FINDINGS_TTL_MS = 20_000;

  const broadcast = (payload) => {
    const data = `data: ${JSON.stringify(payload)}\n\n`;
    for (const res of clients) res.write(data);
  };

  jobs.on('state', (payload) => broadcast(payload));
  if (fixes) fixes.on('state', (payload) => broadcast({ ...payload, jobs: jobs.list() }));

  function persistDefaultRules(nextRules) {
    const rules = typeof nextRules === 'string' ? nextRules : '';
    config.defaultRules = rules;
    if (!configPath) {
      return { defaultRules: rules, persisted: false };
    }
    let onDisk = {};
    if (fs.existsSync(configPath)) {
      try {
        onDisk = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      } catch {
        onDisk = {};
      }
    }
    onDisk.defaultRules = rules;
    fs.writeFileSync(configPath, `${JSON.stringify(onDisk, null, 2)}\n`, 'utf8');
    return { defaultRules: rules, persisted: true };
  }

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);

      if (url.pathname === '/api/config' && req.method === 'GET') {
        return json(res, {
          uiPort: config.uiPort,
          localReviewUrl: config.localReviewUrl,
          repoPath: config.repoPath,
          repoName: config.repoName,
          maxRounds: config.maxRounds,
          defaultReviewer: config.defaultReviewer ?? 'cursor',
          fixDisabled: true,
          defaultRules: config.defaultRules ?? [
            'programing good practice',
            'alligned with https://brightlocal.atlassian.net/wiki/spaces/am/folder/4430856194/Backend',
            'logic is correct',
          ].join('\n'),
          reviewers: [
            { id: 'cursor', label: 'Cursor' },
            { id: 'claude', label: 'Claude' },
            { id: 'codex', label: 'Codex' },
          ],
          // Fix path permanently disabled — review only.
          fixers: [],
        });
      }

      if (url.pathname === '/api/config' && (req.method === 'POST' || req.method === 'PATCH')) {
        const body = await readBody(req);
        if (typeof body.defaultRules !== 'string') {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'defaultRules string required' }));
          return;
        }
        return json(res, persistDefaultRules(body.defaultRules));
      }

      if (url.pathname === '/api/tickets' && req.method === 'GET') {
        return json(res, listTicketsAndSlices({ repoPath: config.repoPath }));
      }

      if (url.pathname === '/api/jobs' && req.method === 'GET') {
        return json(res, { jobs: jobs.list() });
      }

      if (url.pathname === '/api/jobs' && req.method === 'DELETE') {
        const n = jobs.clearAll();
        broadcast({ type: 'jobs', jobs: jobs.list() });
        return json(res, { ok: true, removed: n, jobs: jobs.list() });
      }

      if (url.pathname === '/api/start' && req.method === 'POST') {
        const body = await readBody(req);
        try {
          let ticket = body.ticket;
          let number = body.number;
          const prInput = body.prUrl ?? body.url ?? body.pr ?? null;
          if (prInput && (!ticket || number == null || number === '')) {
            const { resolvePrLink } = await import('./tickets.mjs');
            const resolved = resolvePrLink({
              repoPath: config.repoPath,
              repo: config.repo ?? 'BrightLocal/Tools',
              input: prInput,
            });
            ticket = resolved.ticket;
            number = resolved.number;
          }
          const result = await jobs.start({
            ticket,
            number,
            reviewer: body.reviewer,
            reviewers: body.reviewers,
            rules: body.rules,
          });
          broadcast({ type: 'jobs', jobs: jobs.list() });
          // 200 even when all skipped — UI uses created/skipped (not a hard failure).
          return json(res, {
            ...result,
            ticket,
            number: Number(number),
          });
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }));
          return;
        }
      }

      if (url.pathname === '/api/slice/stop' && req.method === 'POST') {
        const body = await readBody(req);
        const snaps = jobs.stopSlice(body.ticket, body.number);
        broadcast({ type: 'jobs', jobs: jobs.list() });
        return json(res, { jobs: snaps });
      }

      if (url.pathname === '/api/slice/rerun' && req.method === 'POST') {
        const body = await readBody(req);
        try {
          const result = await jobs.rerunSlice(body.ticket, body.number, {
            reviewer: body.reviewer,
            reviewers: body.reviewers,
          });
          broadcast({ type: 'jobs', jobs: jobs.list() });
          return json(res, result);
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }));
          return;
        }
      }

      if (url.pathname === '/api/slice' && req.method === 'DELETE') {
        const body = await readBody(req);
        const n = jobs.removeSlice(body.ticket, body.number);
        broadcast({ type: 'jobs', jobs: jobs.list() });
        return json(res, { ok: true, removed: n, jobs: jobs.list() });
      }

      const stopMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/stop$/);
      if (stopMatch && req.method === 'POST') {
        const snap = jobs.stop(stopMatch[1]);
        if (!snap) {
          res.writeHead(404).end(JSON.stringify({ error: 'job not found' }));
          return;
        }
        broadcast({ type: 'jobs', jobs: jobs.list() });
        return json(res, snap);
      }

      const removeMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (removeMatch && req.method === 'DELETE') {
        if (!jobs.remove(removeMatch[1])) {
          res.writeHead(404).end(JSON.stringify({ error: 'job not found' }));
          return;
        }
        return json(res, { ok: true, jobs: jobs.list() });
      }

      if (url.pathname === '/api/fixes' && req.method === 'GET') {
        return json(res, { fixes: [], fixDisabled: true });
      }

      if (url.pathname === '/api/slice/fix' && req.method === 'POST') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Fix disabled — review only' }));
        return;
      }

      if (url.pathname === '/api/slice/findings' && req.method === 'GET') {
        const ticket = url.searchParams.get('ticket');
        const number = url.searchParams.get('number');
        if (!ticket || !number) {
          res.writeHead(400).end(JSON.stringify({ error: 'ticket and number required' }));
          return;
        }
        const force = url.searchParams.get('force') === '1';
        const cacheKey = `${String(ticket).toUpperCase()}:${Number(number)}`;
        const cached = sliceFindingsCache.get(cacheKey);
        if (!force && cached && Date.now() - cached.at < SLICE_FINDINGS_TTL_MS) {
          return json(res, cached.payload);
        }

        const sliceJobs = jobs.listForSlice(ticket, number);
        const { LocalReviewClient } = await import('./local-review.mjs');
        const lr = new LocalReviewClient(config.localReviewUrl);
        const findings = [];
        const projects = [];
        const seen = new Set();
        const shas = new Set();
        const branches = new Set();
        const jobSlugs = [];

        const perJob = await Promise.all(sliceJobs.map(async (snap) => {
          if (snap.branch) branches.add(String(snap.branch));
          if (!snap.project) {
            return { snap, projectMeta: null, fp: null, data: null };
          }
          jobSlugs.push(snap.project);
          const projectMeta = {
            jobId: snap.id,
            reviewer: snap.reviewer,
            project: snap.project,
            phase: snap.phase,
            running: snap.running,
            openThreads: snap.openThreads,
          };
          const [fp, data] = await Promise.all([
            lr.projectFingerprints(snap.project).catch(() => null),
            lr.listFindings(snap.project, { snippets: false }).catch(() => null),
          ]);
          return { snap, projectMeta, fp, data };
        }));

        for (const row of perJob) {
          if (row.projectMeta) projects.push(row.projectMeta);
          if (row.fp) {
            for (const s of row.fp.shas) shas.add(s);
            for (const b of row.fp.branches) branches.add(b);
          }
          if (!row.data) continue;
          if (typeof row.data.open === 'number') {
            const orch = jobs.get(row.snap.id);
            if (orch && row.data.open !== row.snap.openThreads) {
              orch.applyMeta({ openThreads: row.data.open });
              if (row.projectMeta) row.projectMeta.openThreads = row.data.open;
            }
          }
          for (const f of row.data.findings ?? []) {
            const key = `${f.commitSha ?? ''}|${f.id ?? ''}|${f.path ?? ''}|${f.line ?? ''}`;
            if (seen.has(key)) continue;
            seen.add(key);
            findings.push({
              ...f,
              reviewer: row.snap.reviewer,
              jobId: row.snap.id,
              project: row.snap.project,
            });
          }
        }

        // Orphan / dismissed LR projects: same ticket + shared SHA or branch.
        // Clear dismisses old slugs from jobs but leaves threads on disk —
        // without this join the UI shows 0 while Local Review still has findings.
        let relatedProjects = [];
        try {
          const related = await lr.listRelatedFindings({
            ticketId: ticket,
            shas,
            branches,
            excludeSlugs: jobSlugs,
          });
          relatedProjects = related.relatedProjects ?? [];
          for (const f of related.findings ?? []) {
            const key = `${f.commitSha ?? ''}|${f.id ?? ''}|${f.path ?? ''}|${f.line ?? ''}`;
            if (seen.has(key)) continue;
            seen.add(key);
            findings.push({
              ...f,
              reviewer: f.reviewer ?? f.author ?? 'orphan',
              jobId: null,
              project: f.project,
              orphan: true,
            });
          }
          // Surface orphan open count on a live job for this slice so badges update.
          const orphanOpen = (related.findings ?? []).filter((f) => !f.resolved).length;
          if (orphanOpen > 0 && sliceJobs.length) {
            const primary = sliceJobs.find((s) => s.running) ?? sliceJobs[0];
            const orch = primary ? jobs.get(primary.id) : null;
            if (orch) {
              const snap = orch.snapshot();
              const next = Math.max(Number(snap.openThreads) || 0, orphanOpen);
              if (next !== snap.openThreads) {
                orch.applyMeta({ openThreads: next });
              }
              const proj = projects.find((p) => p.jobId === primary.id);
              if (proj) proj.openThreads = next;
            }
          }
        } catch {
          /* related scan best-effort */
        }

        findings.sort((a, b) => Number(a.resolved) - Number(b.resolved));
        const payload = {
          ticket,
          number: Number(number),
          projects,
          relatedProjects,
          open: findings.filter((f) => !f.resolved).length,
          total: findings.length,
          findings,
        };
        sliceFindingsCache.set(cacheKey, { at: Date.now(), payload });
        return json(res, payload);
      }

      const findingsMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)\/findings$/);
      if (findingsMatch && req.method === 'GET') {
        const orch = jobs.get(findingsMatch[1]);
        if (!orch) {
          res.writeHead(404).end(JSON.stringify({ error: 'job not found' }));
          return;
        }
        const snap = orch.snapshot();
        if (!snap.project) {
          return json(res, { project: null, url: null, open: 0, total: 0, findings: [] });
        }
        const { LocalReviewClient } = await import('./local-review.mjs');
        const lr = new LocalReviewClient(config.localReviewUrl);
        try {
          const data = await lr.listFindings(snap.project);
          if (typeof data.open === 'number' && data.open !== snap.openThreads) {
            orch.applyMeta({ openThreads: data.open });
          }
          return json(res, data);
        } catch (err) {
          return json(res, {
            project: snap.project,
            url: `${config.localReviewUrl}/${snap.project}`,
            open: 0,
            total: 0,
            findings: [],
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const lrFindingsMatch = url.pathname.match(/^\/api\/lr\/findings\/([^/]+)$/);
      if (lrFindingsMatch && req.method === 'GET') {
        const { LocalReviewClient } = await import('./local-review.mjs');
        const lr = new LocalReviewClient(config.localReviewUrl);
        try {
          return json(res, await lr.listFindings(decodeURIComponent(lrFindingsMatch[1])));
        } catch (err) {
          res.writeHead(500).end(JSON.stringify({
            error: err instanceof Error ? err.message : String(err),
          }));
          return;
        }
      }

      const getMatch = url.pathname.match(/^\/api\/jobs\/([^/]+)$/);
      if (getMatch && req.method === 'GET') {
        const orch = jobs.get(getMatch[1]);
        if (!orch) {
          res.writeHead(404).end(JSON.stringify({ error: 'job not found' }));
          return;
        }
        return json(res, orch.snapshot());
      }

      // legacy single-state → jobs list + active
      if (url.pathname === '/api/state' && req.method === 'GET') {
        return json(res, { jobs: jobs.list() });
      }

      if (url.pathname === '/api/events' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify({
          type: 'jobs',
          jobs: jobs.list(),
          fixes: [],
          fixDisabled: true,
        })}\n\n`);
        clients.add(res);
        req.on('close', () => clients.delete(res));
        return;
      }

      let filePath = path.join(publicDir, url.pathname === '/' ? 'index.html' : url.pathname);
      if (!filePath.startsWith(publicDir)) {
        res.writeHead(403).end('forbidden');
        return;
      }
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404).end('not found');
        return;
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream' });
      fs.createReadStream(filePath).pipe(res);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });
}

function json(res, body) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
