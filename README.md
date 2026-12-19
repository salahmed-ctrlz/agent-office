# Agent Office

One shared office for all the AI coding agents working in a single git repo.

Claude Code (and its subagents), Antigravity, Codex, Cursor or any other tool clock in, hold the files they work on, save checkpoints, hand off when their usage runs out, delegate to each other, message and wake each other, and review each other's work against proof. You stay in charge through a live dashboard on your desktop or phone.

It is a skill for coding agents plus one zero-dependency Node 18+ script (`office.mjs`) that works as a CLI, an MCP server, a dashboard server and the hooks for each agent app.

![Dashboard on desktop](docs/dashboard-desktop.png)

## Contents

- [Why](#why)
- [What's in this repo](#whats-in-this-repo)
- [Install the skill](#install-the-skill)
- [Set up a project](#set-up-a-project)
- [Daily use](#daily-use)
- [The listening mechanism](#the-listening-mechanism)
- [Delegation and subagents](#delegation-and-subagents)
- [Reviews: proof, not claims](#reviews-proof-not-claims)
- [Dashboard and phone control](#dashboard-and-phone-control)
- [Upgrading a project](#upgrading-a-project)
- [Working alongside other skills](#working-alongside-other-skills)
- [Command reference](#command-reference)
- [Limits](#limits)
- [Uninstall](#uninstall)

## Why

Run two or three agents on the same codebase and the same problems keep coming up:

- two agents edit the same file and overwrite each other
- an agent hits its usage limit halfway through a task and the next one starts from zero
- one agent says "done" while tests fail or the change was never made
- you end up copying tasks and messages between apps by hand

Agent Office gives every agent the same fixed interface (the agents don't write their own status files or scripts), enforces scope with hooks where the app supports them, and keeps all state in the repo so any agent in any app can pick up where another stopped.

## What's in this repo

```
agent-office/                 the skill (install this)
  SKILL.md                    instructions the agent loads
  scripts/office.mjs          the single script: CLI, MCP server, dashboard, hooks
  assets/dashboard.html       dashboard UI
  assets/PROTOCOL.md          full protocol every agent follows
  references/setup.md         per-app setup details
  references/troubleshooting.md
dist/agent-office.skill       the same skill, packaged as one file
docs/                         screenshots
```

## Install the skill

Pick whichever fits your setup:

- **Claude app (claude.ai / desktop):** upload `dist/agent-office.skill` as a skill.
- **Claude Code:** copy the `agent-office/` folder to `~/.claude/skills/agent-office/` (all projects) or `.claude/skills/agent-office/` (one project).
- **Any other agent:** you don't need the skill to use the office. Once a project is set up, everything goes through `node tools/agent-office/office.mjs`.

Requirements: Node 18 or newer and git. No npm packages.

## Set up a project

Ask your agent "set up agent office in this repo", or run it yourself from the repo root:

```bash
node path/to/agent-office/scripts/office.mjs init --tools claude,antigravity --dry-run
node path/to/agent-office/scripts/office.mjs init --tools claude,antigravity
node tools/agent-office/office.mjs doctor
```

`--dry-run` lists every file it will touch. `--tools` accepts `claude, antigravity, codex, cursor, copilot, windsurf, kiro, cline, roo, gemini, opencode, amp, qwen, droid, aider` or any name.

`init` merges and never overwrites what it didn't write. It creates:

| Path | Purpose |
|---|---|
| `.agent-office/` | live state (gitignored): agents, tasks, holds, messages, activity log |
| `tools/agent-office/` | the script, dashboard, protocol and a checksum manifest |
| `AGENTS.md` | a short marked block pointing agents to the office |
| `CLAUDE.md` | `@AGENTS.md` import |
| `.claude/skills/office/`, `.agents/skills/office/` | the `/office` command for Claude Code and Antigravity |
| `.claude/settings.json` | Claude Code hooks |
| `.agents/hooks.json`, `.codex/hooks.json` | hooks for the Antigravity CLI and Codex, when selected |
| `.git/hooks/pre-commit`, `pre-push` | guards (your existing hooks are chained, not replaced) |

Commit the shared files afterwards.

## Daily use

**Claude Code:** just open the project. The SessionStart hook clocks Claude in and shows its work.

**Antigravity:** type `/office`. It clocks in, shows the current task and the last checkpoint.

**Any other agent:** tell it to run `node tools/agent-office/office.mjs clock-in --as <name>`.

The loop every agent follows:

```bash
office clock-in --as claude                    # who I am, what to do
office start T-003 --as claude                 # take a task, hold its files
office checkpoint --as claude --note "login endpoint done" --next "add expiry test"
office submit --as claude                      # runs verify, goes to review
office clock-out --as claude
```

(`office` here is short for `node tools/agent-office/office.mjs`.)

If an agent runs out of usage mid-task, the next agent runs `clock-in` (or `resume T-003`) and gets the exact checkpoint: what is true now, the next step, files touched, gotchas.

## The listening mechanism

Agents shouldn't burn tokens polling for new work, and you shouldn't have to carry messages between apps. Agent Office delivers messages and wakes agents in five ways, from always-on to opt-in.

### 1. Between tool calls (automatic)

In apps with hooks (Claude Code, Codex, Antigravity CLI), a hook runs after every tool call and injects a short digest of anything new: messages, assignments, review requests, answers from you. An `--urgent` message arrives right after the current tool call, and the Stop hook won't let Claude end its turn with urgent mail unread.

In apps without hooks, every office command prints the same digest, so messages arrive the next time the agent runs any command.

### 2. `wait`: zero-token blocking

```bash
office wait --as antigravity            # default timeout 9 minutes
office wait --as antigravity --timeout 540
```

The agent's shell blocks until something addressed to it arrives (a message, a task, a review request, a decision, a resume), then prints a compact digest and returns. While blocked it costs nothing. The agent handles the event and calls `wait` again. When an agent starts waiting with no task, the manager gets a note that it's free.

This is how Antigravity listens: tell it "clock in and wait for work", and it loops on `wait`.

### 3. Wake-ups (Claude Code)

An idle Claude Code session can be woken when work lands for it. At session start the hook records the path of the session's own inbox socket (never a token). When a task, review request, answer or urgent message arrives, the office posts a short message to that socket and Claude starts working on it.

- at most one wake-up per 20 seconds per session
- `--fyi` messages never wake anyone; neither do messages to yourself
- the session's inbound settings decide whether it accepts
- **works on macOS, Linux and WSL. Not available on native Windows**, where the socket needs a token the office won't store. On native Windows, messages arrive at the next tool call (1) or through `wait`/listen mode (2, 5).

### 4. `watch`: a live feed

```bash
office watch --as claude          # one line per new message or work item
office watch --as claude --once   # print what's new and exit
```

Run it in a terminal to follow one agent, or under Claude Code's Monitor tool to get events while Claude keeps working.

### 5. Listen mode (Claude Code)

```bash
office listen on --agent claude --for 2h
office listen off --agent claude
```

Or toggle it from the dashboard. While on, Claude's Stop hook keeps an idle session waiting instead of ending, so it reacts to new work for hours at a few hundred tokens per wake-up. Press Esc to interrupt at any time.

### Example: Claude plans, Antigravity builds, nobody copies anything

1. In Claude Code: "plan the OTP login feature and delegate the UI to antigravity". Claude creates tasks with `delegate`.
2. In Antigravity: `/office`, then "wait for work". It picks up the UI task from `wait`.
3. Antigravity submits. Claude gets the review request between tool calls (or is woken, or catches it in listen mode), reviews against the packet, passes or sends it back.
4. The answer reaches Antigravity's `wait`. The loop continues until the board is green.

### Message options

```bash
office msg --to antigravity "use the existing Button component" --as claude
office msg --to all "pause pushes, CI is down" --urgent --as claude
office msg --to manager "FYI: found dead code in utils" --fyi --as codex
office consult --to claude "should OTP codes be 6 or 8 digits?" --task T-004 --as antigravity
office ack M-12 --as antigravity       # confirm you acted on an --ack message
office inbox --as antigravity
office thread T-004                    # messages, checkpoints and reviews in order
```

## Delegation and subagents

The manager (default `claude`) turns a goal into tasks another agent can start cold. `delegate` refuses thin briefs and invented details: missing read-first files, npm scripts that `package.json` doesn't define, verify commands that can't fail (`|| true`, `--passWithNoTests`).

```bash
office delegate --as claude --title "OTP request endpoint" \
  --goal "POST /auth/otp sends a 6-digit code, stored hashed, expires in 5 minutes" \
  --scope "src/auth/otp/**" --read "src/auth/login.ts" \
  --accept "code is hashed;expired code rejected;rate limited per email" \
  --verify "npm test -- otp" --constraints "don't touch login.ts" \
  --deliverable "endpoint + tests" --effort M
```

Many tasks at once: `office plan import plan.md` (checks that parallel tasks don't overlap).

**Claude subagents.** Claude can hand a task to one of its own in-app subagents:

```bash
office spawn T-005 --as claude              # worker subagent, gets id claude.s1
office spawn T-005 --review --as claude     # independent reviewer, claude.r1
```

Each subagent gets its own id and scope. Hooks stop it from editing outside its task, and stop the parent from editing the subagent's files.

## Reviews: proof, not claims

- `submit` runs the task's verify command and refuses a "done" with no changes in scope (unless `--no-changes "reason"`).
- A cheat scan flags skipped tests, lint suppressions, empty catch blocks, TODOs, asserts that can't fail, deleted tests, lowered coverage thresholds.
- Reviewers start with `office packet T-005`: brief, diff, verify output, flags.
- A pass must check every acceptance item and give evidence:

```bash
office review T-005 --spec pass --quality pass --checked 1,2,3 --notes "1: hash in otp.ts:22; 2: test expired; 3: limiter test" --as claude
```

The office re-runs verify itself and rejects a pass that fails.

## Dashboard and phone control

```bash
office serve --open        # local dashboard
office serve --phone       # also reachable from your phone (QR code + token)
```

![Dashboard on phone](docs/dashboard-phone.png)

You see every agent, task, hold, checkpoint, message and approval live. From the dashboard you can approve or deny requests (push, deploy, migrations, installs), answer questions, pause one agent or all, turn listen mode on, and grant the manager extra authority for a while (`authority grant …`).

## Upgrading a project

Install the newer skill, then from the project root:

```bash
node path/to/agent-office/scripts/office.mjs sync --dry-run
node path/to/agent-office/scripts/office.mjs sync
node tools/agent-office/office.mjs doctor
```

Sync migrates state (tasks, checkpoints, messages and history are kept), merges new config defaults, refreshes only its own marked blocks, skills and hooks, restores office files an agent edited, and refuses to downgrade. It's idempotent, and it refuses to run from an agent's shell without `--force`, so you approve upgrades.

## Working alongside other skills

- Writes only inside its own marked blocks; never rewrites your `AGENTS.md`, `CLAUDE.md` or settings.
- Chains existing git hooks; never touches `commit-msg`.
- Attribution goes into git notes (`refs/notes/agent-office`), not commit messages, so commit-message rules from other tools stay intact.
- Skips installing `/office` if another skill already uses that name.
- Imports plans from the take-lead skill and keeps their task references.
- `doctor` warns about lefthook and the pre-commit framework.

## Command reference

```
SESSION     clock-in, next, checkpoint, wait, watch, clock-out
SUBAGENTS   spawn T, spawn T --review
DELEGATION  delegate, task add|show|edit|list, plan import|check, route, assign, escalate, rule
WORK        start, submit, packet, review, report, handoff, block, unblock, park, cancel, takeover, resume
FILES/GIT   claim, release, commit, unowned, snapshots, rollback
TALK        msg, inbox, ack, sent, thread, consult, announce, ask, request-approval, approval
HUMAN       approve, deny, answer, authority, pause, unpause, listen
KNOWLEDGE   decide, context list|new|verify
OFFICE      init, sync, doctor, agent list|add|set, serve, board, log, render, gc, dispatch, mcp, uninstall
```

`node tools/agent-office/office.mjs help` prints full usage. The complete rules are in [`agent-office/assets/PROTOCOL.md`](agent-office/assets/PROTOCOL.md); per-app setup in [`references/setup.md`](agent-office/references/setup.md); fixes in [`references/troubleshooting.md`](agent-office/references/troubleshooting.md).

The same commands are available as 43 MCP tools: `node tools/agent-office/office.mjs mcp --family <agent>`.

## Limits

- Hooks enforce scope only in apps that run them (Claude Code, Codex after trusting the hooks, Antigravity CLI). The Antigravity app and IDE follow the rules from the `/office` skill and the protocol, and the git pre-commit guard catches the rest.
- Claude Code wake-ups don't work on native Windows (see above).
- A shell command can still write files a hook didn't see; the pre-commit guard and `unowned` catch these before commit.
- Tested with simulated sessions of each app. Real multi-app use may still turn up rough edges; please open an issue.

## Uninstall

```bash
node tools/agent-office/office.mjs uninstall            # keeps state
node tools/agent-office/office.mjs uninstall --yes --purge
```

Removes only what the office installed.
