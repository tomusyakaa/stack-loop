import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { resolveCodexSandboxArgs } from './runner.mjs';

/**
 * Run a Codex non-interactive phase. Streams output to a log file and resolves
 * with { code, logPath, tail }.
 *
 * REVIEW ONLY: never --dangerously-bypass-approvals-and-sandbox.
 * Network to Local Review is required; see resolveCodexSandboxArgs().
 */
export async function runCodexPhase({
  bin = 'codex',
  cwd,
  prompt,
  logDir,
  phase,
  round,
  model,
  sandbox = 'workspace-write',
  fullAuto = false,
  networkForLocalReview = true,
  addDir = [],
}) {
  await mkdir(logDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = path.join(logDir, `${stamp}-r${round}-${phase}.log`);
  const out = createWriteStream(logPath, { flags: 'a' });

  void fullAuto;
  const { args: sandboxArgs, label } = resolveCodexSandboxArgs({
    sandbox,
    networkForLocalReview,
  });
  const args = ['exec', '-C', cwd, ...sandboxArgs];
  if (model) {
    args.push('-m', model);
  }
  for (const dir of addDir) {
    args.push('--add-dir', dir);
  }
  args.push(prompt);

  out.write(`# codex sandbox=${label}\n`);

  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let tail = '';
    const append = (chunk) => {
      const text = chunk.toString();
      out.write(text);
      tail = (tail + text).slice(-8000);
    };

    child.stdout.on('data', append);
    child.stderr.on('data', append);

    child.on('close', (code) => {
      out.end();
      resolve({ code: code ?? 1, logPath, tail });
    });

    child.on('error', (err) => {
      out.write(String(err));
      out.end();
      resolve({ code: 1, logPath, tail: String(err) });
    });
  });
}
