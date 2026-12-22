# Setup details

## Contents
1. Claude Code
2. Antigravity
3. Codex
4. Gemini CLI
5. Any other agent or LLM
6. Dashboard and phone control
7. Headless dispatch (optional)
8. Configuration reference
9. Windows, worktrees, monorepos

## 0. The common setup: Claude Code (desktop or terminal) + the Antigravity app

No CLI agents needed.

1. In Claude Code, the session clocks in by itself (SessionStart hook). As manager it plans with `delegate` / `plan import`.
2. **Work Claude can do in parallel**: `spawn T --as claude` and launch the printed prompt with the Agent/Task tool. Each subagent gets its own identity, scope fence and fixed report shape; review with `packet` and `spawn T --review`.
3. **Work for Gemini in Antigravity**: assign it (`assign T --to antigravity`). Open Antigravity in the same folder and type `/office`. It clocks in, works, checkpoints and submits, then leaves `wait` running in the background and ends its turn. Keep that chat open: the next task, reply or review wakes it.
4. **Coming back**: when Antigravity submits or asks something, the idle Claude Code session wakes up by itself, on Windows too, and handles it. The dashboard shows everything.
5. **Allowlist the office command** in Antigravity's terminal permissions (`node tools/agent-office/office.mjs`) so `/office`, `checkpoint` and `wait` don't need a click each time. Without it the listener stops at a permission prompt. Keep other commands on request-review.
6. **Check the machine once**: `node tools/agent-office/office.mjs selftest`.

## 1. Claude Code

Installed automatically by `init` into `.claude/settings.json` (merged with existing settings):

- `env.OFFICE_AGENT = "claude"`: marks every shell command Claude runs as an agent command, so the push guard applies and impersonating another agent is refused.
- `permissions.allow`: `Bash(node tools/agent-office/office.mjs:*)` so office commands don't prompt every time.
- Hooks (all run `node "$CLAUDE_PROJECT_DIR/tools/agent-office/office.mjs" hook …`):
  - **SessionStart**: clocks the session in, picks `claude` or `claude-2`…, injects the work brief into context.
  - **PreToolUse** on Edit/Write/MultiEdit/NotebookEdit: blocks edits to files another agent holds and to unclaimed hotspots (exit code 2 with instructions).
  - **UserPromptSubmit**: when you type to Claude, unread office messages are added to its context.
  - **PostToolUse** (all tools): logs edited files to the task, and delivers new non-fyi messages (and pauses) right after any tool call, so Claude reacts mid-turn.
  - **SubagentStop**: a subagent bound to an office identity can't return while its task is still in progress without submitting or reporting why.
  - **Subagent identity**: hook input carries `agent_id` for subagent tool calls; the first `clock-in --as claude.sN` binds it, so every later edit is checked against that subagent's own task scope.
  - **Stop, in the background** (`hook listen`, `asyncRewake`, 24 h limit): the listener. It waits after each turn and exits with code 2 when something arrives, which starts a new turn. It ends when you type, when a newer one starts, on SessionEnd, when Claude Code exits, or after `listen.maxHours`. It does not run in `claude -p`.
  - **SessionEnd**: stops the listener.
  - **Inbox socket** (macOS, Linux, WSL): a second way to wake a session that hasn't finished its first turn yet. Disable with `"wake": {"socket": false}`.
  - **Stop**: refuses to end the turn while urgent messages are unread, or if files were edited since the last checkpoint (disable the latter with `"claude": {"stopGuard": false}` in `.agent-office/config.json`). With autonomy balanced or higher it also points to the next ready task or waiting review, once each.
- `.mcp.json`: the `agent-office` MCP server (Claude Code asks once to approve project MCP servers). The CLI works without it.

Hooks fail open: if anything goes wrong inside a hook, the edit is allowed and a note goes to stderr. Your development flow never breaks because of the office.

## 2. Antigravity

- **The `/office` skill** at `.agents/skills/office/SKILL.md`: the app loads workspace skills automatically and as a slash command. It holds the whole worker protocol and command list, so the agent never improvises its own process.
- Also reads `AGENTS.md` and `GEMINI.md`; `init` writes an always-on rule at `.agents/rules/agent-office.md`.
- **Hooks** in `.agents/hooks.json` (group `agent-office`): SessionStart clock-in, PreToolUse on `write_file|edit_file` (held files, scope, pause, office files), PostInvocation message delivery, Stop (urgent mail, listen mode). Antigravity's documentation lists hooks for the app, the IDE and the CLI; check they are on in Settings → Customizations → Hooks. If yours doesn't run them, the `/office` skill, git guards, review gates and the unowned-changes list still apply.
- **Listening**: the app moves a command that runs longer than 10 seconds to the background and wakes the chat when it ends, so one `wait` (4 hours by default) is one listener. Without a running `wait`, nothing can wake an idle Antigravity chat.
- New conversations reuse the id `antigravity` unless another Antigravity session was active in the last 3 minutes.
- MCP is optional and global (MCP servers → raw config), pointing at one repo:
  `"agent-office": {"command":"node","args":["/abs/path/tools/agent-office/office.mjs","mcp","--family","antigravity"]}`

## 3. Codex

- Reads `AGENTS.md` natively.
- `init` writes `.codex/config.toml` with the MCP server and `shell_environment_policy.set = { OFFICE_AGENT = "codex" }`. If you already had a `[shell_environment_policy]` table, init leaves a comment instead: add `OFFICE_AGENT = "codex"` to its `set` yourself.
- Codex loads project config only for trusted projects: trust the project once.
- **Hooks** in `.codex/hooks.json`: SessionStart (clock-in context), UserPromptSubmit and PostToolUse (message delivery), PreToolUse on `apply_patch|Edit|Write` (blocks held files, scope, pause, office files; patch paths are read from the patch), Stop. Codex runs project hooks only after you review and trust them in `/hooks`.
- If Codex can't start the MCP server because of its working directory, replace the relative path in args with the absolute path of `tools/agent-office/office.mjs`.
- Codex cloud tasks run in a remote sandbox and can't see `.agent-office/`. Use local Codex for office work.

## 4. Gemini CLI

- Reads `GEMINI.md` (points to AGENTS.md). `init` adds the MCP server to `.gemini/settings.json`.
- For headless use, allow the office command in Gemini CLI's tool settings so it isn't blocked waiting for approval.

## 5. Any other agent or LLM

`init --tools …` knows these profiles and writes their always-on rule files (and MCP entries where a project-level config exists):

| Tool | Rule file written | MCP |
|---|---|---|
| cursor | `.cursor/rules/agent-office.mdc` (alwaysApply) | `.cursor/mcp.json` |
| copilot | Agent Office block in `.github/copilot-instructions.md` | `.vscode/mcp.json` |
| windsurf | `.windsurf/rules/agent-office.md` (always_on) | global, add manually |
| kiro | `.kiro/steering/agent-office.md` (inclusion: always) | manual |
| cline | `.clinerules/agent-office.md` | global, add manually |
| roo | `.roo/rules/agent-office.md` | manual |
| opencode, amp, droid, qwen, jules | read AGENTS.md natively | manual |
| aider | none (start it with `aider --read AGENTS.md`) | n/a |

These rule locations follow each tool's documented conventions at the time of writing; if a tool ignores its file, tell it once: "read AGENTS.md and clock in as <name>".

Anything else that can run a shell command can join with any short lowercase name. Unknown names start with **trust low** (low-risk tasks only, cannot review normal-risk work). Register and tune them:

```
node tools/agent-office/office.mjs agent add mylocal --tool ollama --strengths docs,tests --cost low
node tools/agent-office/office.mjs agent set mylocal --trust normal
```

Trust changes are human-only. `--cost low|standard|premium` steers routing: cheap agents get small low-risk work, premium agents get high-risk work.

## 6. Dashboard and phone control

```
node tools/agent-office/office.mjs serve                 # http://localhost:7420 (next free port if taken)
node tools/agent-office/office.mjs serve --phone         # also on your Wi-Fi, with a pairing QR code
node tools/agent-office/office.mjs serve --phone --rotate-token   # new QR; unpairs every phone
node tools/agent-office/office.mjs render                # static snapshot file
```

Tabs: **Home** (needs you, agents, in progress, activity), **Board** (filterable kanban; tap a card for brief, plan, last checkpoint, thread, diff, assign, reviewer, priority, review pass/changes, message, escalate, cancel), **Messages** (send urgent/normal/fyi with optional ack; read and ack status per message), **Activity** (log, decisions, context freshness), **Control** (manager authority toggles with duration, roster trust, phone pairing, theme, sound). The header has **New task** and **Pause all**. Updates are live (server-sent events, about one second).

**Phone setup**: start `serve --phone` on the computer, open the dashboard there, go to Control → Phone, scan the QR with the phone camera. The phone stays paired for 30 days, across restarts. Add it to the home screen for an app icon. Pairing info is only shown on the computer itself.

**Away from home**, pick one:
- **Tailscale** (recommended): install on computer and phone, then open `http://<computer-tailscale-ip>:7420/?k=<token>` once (the token is in the terminal output). Private, nothing exposed to the internet.
- **Tunnel** (cloudflared, ngrok): `cloudflared tunnel --url http://localhost:7420`, then open the tunnel URL with `?k=<token>` once. Works anywhere, but anyone with the full link can control the office; rotate the token afterwards with `--rotate-token`.

**Security model**: localhost access needs no pairing. Every non-local request needs the paired session cookie (HttpOnly, SameSite=Strict, stored only as a hash in `.agent-office/remote.json` with mode 600); wrong pairing attempts are rate-limited; actions require a CSRF header; plain HTTP on your LAN is unencrypted, so use it on networks you trust (Tailscale encrypts). The dashboard acts as the human, so start it from your own terminal rather than asking an agent to.

## 7. Headless dispatch (optional)

Off by default because each run spends that tool's usage. Enable per agent (human only):

```
node tools/agent-office/office.mjs agent set codex --headless on --headless-command 'codex exec --full-auto "{prompt}"'
node tools/agent-office/office.mjs agent set claude --headless on --headless-command 'claude -p "{prompt}" --permission-mode acceptEdits'
node tools/agent-office/office.mjs agent set gemini --headless on --headless-command 'gemini --approval-mode auto_edit -p "{prompt}"'
node tools/agent-office/office.mjs dispatch --dry-run     # see what would run
node tools/agent-office/office.mjs dispatch               # keep running; Ctrl+C stops it and its children
```

The dispatcher launches an agent only when it is not already in a session, is not cooling down after reporting low usage, has work (continue, start, review, or route for the manager), and is under the hourly cap. Runs are killed after `maxRunMinutes`, logged under `.agent-office/runs/`, and run with `OFFICE_HEADLESS=1`, which blocks pushes and human-only commands. Verify each tool's CLI flags for your installed version; the command template is yours to adjust.

## 8. Configuration reference (`.agent-office/config.json`)

| Key | Default | Meaning |
|---|---|---|
| manager | claude | Agent family that plans, routes, reviews |
| heartbeatTtlMinutes | 45 | Silence after which an agent is "stale" and its work can be taken over |
| verifyTimeoutSeconds | 900 | Max verify run time on submit |
| briefMaxChars | 6000 | Cap on resume briefs to protect the next agent's context |
| doneVisible | 30 | Done tasks kept on the board before gc archives them |
| commitGuard | block | `block` or `warn` for agent commits containing others' held files |
| pushPolicy | human | `human` (agents need approval) or `open` |
| hotspots | lockfiles, migrations, env, CI… | Globs that must be claimed explicitly |
| protectedActions | push, deploy, migration… | Actions agents must request |
| claude.stopGuard / preEditGuard | true | Claude Code hook behaviours |
| autonomy, agents.<id>.autonomy | balanced | `guided`, `balanced` or `independent` |
| listen.auto / maxHours / maxWakesPerHour | true / 12 / 20 | Claude Code background listener and its loop guard |
| talk.replyMinutes | 20 | When unanswered questions are pointed out |
| debate.minutes | 30 | When a debate may move on without someone |
| breakRoom.enabled / minMinutes / maxPerDay | true / 15 / 6 | Break room limits |
| agents.<id>.avoid | none | Kinds of work it would rather not get |
| dispatch.* | 4/h, 1 concurrent, 45 min | Headless limits |
| agents.<id> | tool, strengths, trust, headless | Per-agent routing and permissions |

Edit with `agent set` where possible; edit the JSON directly for the rest (it is validated on load, and a corrupted file is backed up and reset).

## 9. Windows, worktrees, monorepos

- **Windows**: works with Node 18+ and Git for Windows. Paths are normalized to forward slashes. Git hooks are `sh` scripts that Git for Windows runs. Claude Code hooks use `$CLAUDE_PROJECT_DIR`, which Claude Code's Git Bash shell expands.
- **Worktrees**: all worktrees of a repo share one `.agent-office/` (in the main worktree), so agents on different branches still see each other. Snapshots and diffs are per worktree.
- **Monorepos**: scopes are globs from the repo root (`apps/web/src/**`). Put package manifests of each app in `hotspots` if several agents touch them.
