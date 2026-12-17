# Stack Loop

Review-only stacked PR review UI for local agents (Cursor / Claude / Codex) — findings land in the UI and Local Review; **Fix is disabled**.

Lives **outside** the Tools repo. Runs as a macOS LaunchAgent on **http://127.0.0.1:5630**.

## How it works

1. **Pick a ticket** — filter/select from the Tools worktree stack
2. **Pick a slice** — choose the PR/slice to review
3. **Pick reviewers** — Cursor, Claude, and/or Codex
4. **Start** — agents run review-only (no file edits, no git mutations)
5. **Findings** — show in Stack Loop tabs + Local Review; you own all fixes

![How Stack Loop works — click-through: filter ticket → pick slice → reviewers → open findings across stacked slices](docs/how-it-works.gif)

## Run (LaunchAgent — survives quitting Cursor/Grok)

| | |
| --- | --- |
| **Label** | `com.tomusiakanton.stack-loop` |
| **Plist** | `~/Library/LaunchAgents/com.tomusiakanton.stack-loop.plist` |
| **URL** | **http://127.0.0.1:5630** |
| **Logs** | `.state/launchd.out.log` / `.state/launchd.err.log` |
| **PATH** | LaunchAgent `EnvironmentVariables.PATH` must include `~/.local/bin` + Homebrew (`/opt/homebrew/bin`). Bare `agent`/`claude`/`npx` under launchd otherwise die with `spawn … ENOENT`. Prefer absolute bins in `config.json` too. |

```bash
# Start (or reload after editing the plist)
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.tomusiakanton.stack-loop.plist
# if already loaded: launchctl kickstart -k gui/$(id -u)/com.tomusiakanton.stack-loop

# Stop
launchctl bootout gui/$(id -u)/com.tomusiakanton.stack-loop

# Status
launchctl print gui/$(id -u)/com.tomusiakanton.stack-loop | head -20
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:5630/api/config
```

Double-click **Stack Loop.command** only opens the dashboard in a browser (it does not start a second server). For a one-off foreground run instead of the agent:

```bash
cd /Users/tomusiakanton/work/stack-loop
# stop the agent first, or it will fight for :5630
launchctl bootout gui/$(id -u)/com.tomusiakanton.stack-loop
node bin/stack-loop.mjs
```

## What you need

1. **Node 20+**
2. At least one reviewer CLI: **Cursor Agent** (`agent`), **Claude Code** (`claude`), and/or **Codex CLI** (`codex`) — logged in
3. **Local Review** — `npx local-review` (UI on `:5622`)

## Whose turn

| Dashboard | Meaning |
| --- | --- |
| `reviewer` | Agent is posting review threads |
| `human` + phase `ready` | Review finished — you own fixes / publish / merge |
| `error` | Config / Local Review / logs under `.state/logs/` |

## Safety (review only)

- Binds to `127.0.0.1` only
- **`POST /api/slice/fix` returns 403** with `Fix disabled — review only`
- **Cursor:** `--mode ask` + `--force` (ask allows network/curl to Local Review)
- **Claude:** `--permission-mode plan` + `--disallowed-tools Edit,Write,NotebookEdit` (Bash/curl kept for LR posts; never `--dangerously-skip-permissions`)
- **Codex:** `-s workspace-write` + `-c sandbox_workspace_write.network_access=true` so curl to Local Review works. (`-s read-only` blocks network → false `REVIEW_DONE open=0`.) Never `--dangerously-bypass-approvals-and-sandbox`. Optional: set `codex.sandbox` to `permission-profile` / `read-only-network` for FS read-only + network via Codex permission profiles.
- Prompts **MUST** post findings to Local Review and **MUST NOT** edit source or run mutating git
- Stop anytime from the UI

## Config

See `config.example.json`. Important keys:

- `repoPath` — Tools git root (must stay `/Users/tomusiakanton/work/Tools`)
- `project` — Local Review slug (optional; Start can auto-create)
- `maxRounds` — stop after N review rounds
- `defaultReviewer` — `cursor` | `claude` | `codex`
- `codex.sandbox` — `workspace-write` (default, reliable LR network) or `permission-profile` / `read-only-network`
- `codex.networkForLocalReview` — `true` (default)
