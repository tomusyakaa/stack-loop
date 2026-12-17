import { execFileSync } from 'node:child_process';

export class LocalReviewClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  async ok() {
    try {
      const res = await fetch(`${this.baseUrl}/api/projects`);
      return res.ok;
    } catch {
      return false;
    }
  }

  async listProjects() {
    const res = await fetch(`${this.baseUrl}/api/projects`);
    if (!res.ok) throw new Error(`Local Review projects: HTTP ${res.status}`);
    return res.json();
  }

  async getProject(slug) {
    const res = await fetch(`${this.baseUrl}/api/projects/${encodeURIComponent(slug)}`);
    if (!res.ok) throw new Error(`Local Review project ${slug}: HTTP ${res.status}`);
    return res.json();
  }

  /**
   * Count open actionable threads across a project.
   * Prefer review files when the summary API doesn't expose unresolved totals.
   */
  async openThreadStats(slug) {
    const project = await this.getProject(slug);
    const repos = project.repos ?? project.project?.repos ?? [];
    let open = 0;
    let commits = 0;
    const byCommit = [];

    for (const repo of repos) {
      const name = repo.name ?? repo.slug;
      for (const commit of repo.commits ?? []) {
        if (commit.status === 'merged') continue;
        commits += 1;
        const unresolved = typeof commit.unresolved === 'number'
          ? commit.unresolved
          : await this.#countOpenForCommit(slug, name, commit.sha ?? commit.full ?? commit.id);
        open += unresolved;
        byCommit.push({
          repo: name,
          short: commit.short ?? (commit.sha ?? '').slice(0, 7),
          title: commit.title ?? commit.subject ?? '',
          status: commit.status ?? 'draft',
          unresolved,
        });
      }
    }

    return { open, commits, byCommit, project };
  }

  async #countOpenForCommit(project, repo, sha) {
    if (!sha) return 0;
    const review = await this.#getReview(project, repo, sha);
    const threads = review.threads ?? [];
    return threads.filter((t) => t.resolved !== true && t.publish !== true).length;
  }

  async #getReview(project, repo, sha) {
    const res = await fetch(
      `${this.baseUrl}/api/projects/${encodeURIComponent(project)}/repos/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}/review`,
    );
    if (!res.ok) return { threads: [] };
    return res.json();
  }

  /**
   * Cut a small window of source around the thread line from that commit.
   */
  #snippetAt(repoPath, sha, filePath, line, radius = 5) {
    if (!repoPath || !sha || !filePath || line == null || Number(line) < 1) return null;
    try {
      const raw = execFileSync(
        'git',
        ['-C', repoPath, 'show', `${sha}:${filePath}`],
        { encoding: 'utf8', maxBuffer: 4_000_000 },
      );
      const lines = raw.split('\n');
      const focus = Number(line);
      const idx = Math.min(Math.max(focus - 1, 0), Math.max(lines.length - 1, 0));
      const start = Math.max(0, idx - radius);
      const end = Math.min(lines.length, idx + radius + 1);
      const rows = [];
      for (let i = start; i < end; i += 1) {
        rows.push({
          n: i + 1,
          text: lines[i] ?? '',
          focus: i + 1 === focus,
        });
      }
      return {
        startLine: start + 1,
        endLine: end,
        focusLine: focus,
        lines: rows,
        text: rows.map((r) => `${String(r.n).padStart(4, ' ')} | ${r.text}`).join('\n'),
      };
    } catch {
      return null;
    }
  }

  /**
   * Flatten all review threads for a project (for the Stack Loop UI).
   * @param {string} slug
   * @param {{ snippets?: boolean }} [opts] — git snippets are expensive; off by default
   */
  async listFindings(slug, { snippets = false } = {}) {
    const project = await this.getProject(slug);
    const repos = project.repos ?? project.project?.repos ?? [];
    const findings = [];

    /** @type {Promise<void>[]} */
    const commitJobs = [];
    for (const repo of repos) {
      const name = repo.name ?? repo.slug;
      const repoPath = repo.path ?? null;
      for (const commit of repo.commits ?? []) {
        if (commit.status === 'merged') continue;
        const sha = commit.sha ?? commit.full ?? commit.id;
        if (!sha) continue;
        commitJobs.push((async () => {
          const review = await this.#getReview(slug, name, sha);
          for (const t of review.threads ?? []) {
            if (t.publish === true) continue;
            const comments = t.comments ?? [];
            // Prefer the original review comment, not the later "Fixed in …" reply
            const reviewComment = comments.find((c) => {
              const a = String(c.author ?? '').toLowerCase();
              return a && a !== 'author' && a !== 'human';
            }) ?? comments[0] ?? {};
            const last = comments[comments.length - 1] ?? {};
            const path = t.path ?? null;
            const line = t.line ?? null;
            findings.push({
              id: t.id,
              repo: name,
              commit: commit.short ?? String(sha).slice(0, 7),
              commitSha: sha,
              commitTitle: commit.title ?? commit.subject ?? '',
              path,
              line,
              resolved: t.resolved === true,
              author: reviewComment.author ?? null,
              body: reviewComment.body ?? '',
              reply: last !== reviewComment ? (last.body ?? null) : null,
              comments: comments.length,
              snippet: snippets ? this.#snippetAt(repoPath, sha, path, line) : null,
            });
          }
        })());
      }
    }
    await Promise.all(commitJobs);

    findings.sort((a, b) => Number(a.resolved) - Number(b.resolved));
    return {
      project: slug,
      url: `${this.baseUrl}/${encodeURIComponent(slug)}`,
      open: findings.filter((f) => !f.resolved).length,
      total: findings.length,
      findings,
    };
  }

  /**
   * Commit SHAs + branch names for a Local Review project (for orphan join).
   * @returns {Promise<{ shas: string[], branches: string[] }>}
   */
  async projectFingerprints(slug) {
    const project = await this.getProject(slug);
    const repos = project.repos ?? project.project?.repos ?? [];
    const shas = [];
    const branches = [];
    for (const repo of repos) {
      if (repo.branch) branches.push(String(repo.branch));
      if (repo.end && !branches.includes(String(repo.end))) branches.push(String(repo.end));
      for (const commit of repo.commits ?? []) {
        const sha = commit.sha ?? commit.full ?? commit.id;
        if (sha) shas.push(String(sha));
        const br = commit.branch?.name ?? commit.branch;
        if (br && !branches.includes(String(br))) branches.push(String(br));
      }
    }
    return { shas, branches };
  }

  /**
   * Findings on OTHER Local Review projects for the same ticket that share
   * commit SHAs or branch names with the active slice — e.g. after Clear
   * dismissed old slugs while threads remain on disk.
   *
   * @param {{
   *   ticketId: string,
   *   shas?: Iterable<string>,
   *   branches?: Iterable<string>,
   *   excludeSlugs?: Iterable<string>,
   * }} opts
   */
  async listRelatedFindings({
    ticketId,
    shas = [],
    branches = [],
    excludeSlugs = [],
  }) {
    const ticket = String(ticketId ?? '').toUpperCase();
    if (!ticket) {
      return { findings: [], relatedProjects: [] };
    }
    const shaSet = new Set([...shas].map(String).filter(Boolean));
    const branchSet = new Set([...branches].map(String).filter(Boolean));
    const exclude = new Set([...excludeSlugs].map(String));
    if (!shaSet.size && !branchSet.size) {
      return { findings: [], relatedProjects: [] };
    }

    let payload;
    try {
      payload = await this.listProjects();
    } catch {
      return { findings: [], relatedProjects: [] };
    }

    const prefix = `${ticket}-`;
    const candidates = (payload.projects ?? []).filter((p) => {
      const slug = String(p?.slug ?? '');
      if (!slug || exclude.has(slug)) return false;
      return slug.toUpperCase().startsWith(prefix);
    });

    const batches = await Promise.all(candidates.map(async (p) => {
      const slug = p.slug;
      let fp;
      try {
        fp = await this.projectFingerprints(slug);
      } catch {
        return null;
      }
      const shaHit = fp.shas.some((s) => shaSet.has(s));
      const branchHit = fp.branches.some((b) => branchSet.has(b));
      if (!shaHit && !branchHit) return null;

      let data;
      try {
        data = await this.listFindings(slug, { snippets: false });
      } catch {
        return null;
      }
      if (!data.findings?.length) return null;

      return {
        related: {
          project: slug,
          title: p.title ?? null,
          open: data.open,
          total: data.total,
          url: data.url,
        },
        findings: data.findings.map((f) => ({
          ...f,
          project: slug,
          orphan: true,
          reviewer: f.author ?? null,
        })),
      };
    }));

    const findings = [];
    const relatedProjects = [];
    const seenThread = new Set();
    for (const batch of batches) {
      if (!batch) continue;
      relatedProjects.push(batch.related);
      for (const f of batch.findings) {
        const key = `${f.commitSha ?? ''}|${f.id ?? ''}|${f.path ?? ''}|${f.line ?? ''}`;
        if (seenThread.has(key)) continue;
        seenThread.add(key);
        findings.push(f);
      }
    }

    findings.sort((a, b) => Number(a.resolved) - Number(b.resolved));
    return {
      findings,
      relatedProjects,
      open: findings.filter((f) => !f.resolved).length,
      total: findings.length,
    };
  }
}
