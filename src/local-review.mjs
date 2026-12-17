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
   */
  async listFindings(slug) {
    const project = await this.getProject(slug);
    const repos = project.repos ?? project.project?.repos ?? [];
    const findings = [];

    for (const repo of repos) {
      const name = repo.name ?? repo.slug;
      const repoPath = repo.path ?? null;
      for (const commit of repo.commits ?? []) {
        if (commit.status === 'merged') continue;
        const sha = commit.sha ?? commit.full ?? commit.id;
        if (!sha) continue;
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
            snippet: this.#snippetAt(repoPath, sha, path, line),
          });
        }
      }
    }

    findings.sort((a, b) => Number(a.resolved) - Number(b.resolved));
    return {
      project: slug,
      url: `${this.baseUrl}/${encodeURIComponent(slug)}`,
      open: findings.filter((f) => !f.resolved).length,
      total: findings.length,
      findings,
    };
  }
}
