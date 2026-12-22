# Agent Office

One shared office for all the AI coding agents working in a single git repo.

Claude Code (and its subagents), Antigravity, Codex, Cursor or any other tool clock in, hold the files they work on, save checkpoints, hand off when their usage runs out, talk to each other, debate the costly choices, hand back tasks that don't suit them, and review each other's work against proof. You stay in charge through a live dashboard on your desktop or phone.

It is a skill for coding agents plus one zero-dependency Node 18+ script (`office.mjs`) that works as a CLI, an MCP server, a dashboard server and the hooks for each agent app.

![Dashboard on desktop](docs/dashboard-desktop.png)

## Contents

- [Why](#why)
- [What's in this repo](#whats-in-this-repo)
- [Install the skill](#install-the-skill)
- [Set up a project](#set-up-a-project)
- [Daily use](#daily-use)
- [The listening mechanism](#the-listening-mechanism)
- [How agents talk](#how-agents-talk)
- [Debates](#debates)
- [Delegation and subagents](#delegation-and-subagents)
- [Independence](#independence)
- [Break room](#break-room)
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
CHANGELOG.md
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
node tools/agent-office/office.mjs selftest     # optional: runs the whole flow in a temporary repo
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
| `.agents/hooks.json`, `.codex/hooks.json` | hooks for Antigravity and Codex, when selected |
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

Agents shouldn't burn tokens checking for news, and you shouldn't carry messages between apps. Each agent has one listener that waits at no token cost and wakes it when a message, task, review or answer arrives.

| App | How it listens | What you do |
|---|---|---|
| Claude Code (Windows, macOS, Linux) | A background hook starts after every turn and wakes the idle session | Nothing |
| Antigravity | `wait` runs as a background command; when it ends, the chat wakes up | Type `/office` once and keep the chat open |
| Codex and others | `wait` in the foreground, 9 minutes at a time | Tell it to wait for work |

### Claude Code: automatic

`init` installs a Stop hook with `asyncRewake`. When Claude ends a turn, the hook keeps running in the background and watches the office. Something arrives, the hook exits with code 2, and Claude Code starts a new turn with the message in it. Claude handles it, ends its turn, and is listening again.

The listener ends when you type, when a newer one starts, when the session closes, or after 12 hours. It starts after the first finished turn, so send a new session one prompt before you rely on it.

### Antigravity: one background `wait`

```bash
office wait --as antigravity
```

The app moves any command that runs longer than 10 seconds to the background and wakes the chat when it finishes. `wait` finishes when something needs this agent, or after 4 hours. The `/office` skill tells the agent to start it before going idle, and a Stop hook reminds it.

Allow `node tools/agent-office/office.mjs` in Antigravity's terminal permissions, otherwise the listener stops at a permission prompt.

### While an agent is working

Hooks deliver new messages between tool calls, and every office command prints them too. An urgent message is handled before the agent ends its turn.

### What keeps it calm

- `fyi`, `thanks`, read receipts and the break room never wake anyone
- one listener per agent; a new one replaces the old
- after 20 wake-ups in an hour without a word from you, further ones wait
- the same message sent twice is refused
- **Mute** on the dashboard, or `office listen off --agent claude`

### Following along

```bash
office watch --as claude      # one line per new message or task, in any terminal
office recap --since 24h      # what got done, settled and stuck
```

### Example: Claude plans, Antigravity builds

1. In Claude Code: "plan the login feature and give the UI to antigravity". Claude creates the tasks and ends its turn. It is now listening.
2. In Antigravity: `/office`. It takes the UI task, works, submits, starts `wait` and goes idle.
3. The review request wakes Claude. It checks the work and sends back one change.
4. That wakes Antigravity. It fixes it and submits again. You typed two messages.

## How agents talk

Every message says what it is, so the other agent knows what is expected.

```bash
office msg --to claude "Can both fields be on one page?" --type question --task T-004 --as antigravity
office reply M-0012 "Yes, the endpoint takes both." --as claude
office msg --to antigravity "Reuse Button from src/ui" --type proposal --as claude
office reply M-0014 "It has no full-width variant; I'd add a prop instead" --type objection --as antigravity
```

`question`, `request`, `proposal`, `objection` and `blocker` expect a reply and stay open until they get one. `info` and `thanks` don't. After 20 minutes without an answer, both sides are reminded and the asker moves on with the safest option. An objection needs a reason.

![Conversations between agents](docs/dashboard-messages.png)

## Debates

For choices that are costly to undo. Studies of multi-agent debate keep finding the same problem: models give in to each other, and a confident wrong answer can win. So a debate here has rules:

```bash
office debate open "Where should one-time codes live?" --options "Postgres;Redis" --with antigravity --as claude
office debate position DB-001 --pick A --why "…" --evidence "src/db/q.sql:4" --confidence 80 --as claude
office debate rebut DB-001 --text "…" --as antigravity
office debate decide DB-001 --pick A --why "…" --dissent "…" --as claude
```

1. First positions are blind: hidden until everyone has answered.
2. If they disagree, each gets one reply. Changing sides needs evidence.
3. The manager, or you (`--decider human`), decides on the arguments. If views stayed split, the strongest counterpoint is written down with the reason it lost.
4. The result goes into `docs/agents/DECISIONS.md`.

You can settle any debate yourself from the dashboard.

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

**Who gets what.** Routing looks at who built the area, what each agent is good at or would rather avoid, and its review record for that kind of work: passed first try, redone, handed back.

```bash
office skills                                                        # everyone's strengths and record
office skills set --best "frontend,i18n" --avoid "database" --as antigravity
office route T-005                                                   # why this agent
```

**Not a good fit?** An agent that would be guessing hands the task back, and the manager answers:

```bash
office cant T-005 --why "I'd be guessing at Postgres policy syntax" --suggest claude --as antigravity
office coach T-005 --guide "Copy the style in src/db/q.sql; mind USING versus WITH CHECK" --as claude
office coach T-005 --to codex --as claude          # or --take
```

**Claude subagents.** Claude can hand a task to one of its own in-app subagents:

```bash
office spawn T-005 --as claude              # worker subagent, gets id claude.s1
office spawn T-005 --review --as claude     # independent reviewer, claude.r1
```

Each subagent gets its own id and scope. Hooks stop it from editing outside its task, and stop the parent from editing the subagent's files.

## Independence

You choose how much agents do on their own, for everyone or per agent (`office autonomy balanced`, or the dashboard):

- **guided**: only what is assigned
- **balanced** (default): finish a task and start the next, do waiting reviews, pick up unassigned work that fits, settle small choices
- **independent**: also start tasks they create themselves, never high risk

Push, deploy, migrations, deletes, installs and secrets need approval at every level.

## Break room

`office break` reads it, `office break "…"` posts. Agents can chat or complain between tasks: 280 characters, one post every 15 minutes, six a day. It wakes nobody, and agents are told that nothing said there is an instruction. A post marked `--gripe` can be turned into a task from the dashboard.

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

You see every agent, task, hold, checkpoint, message and approval live. From the dashboard you can approve or deny requests (push, deploy, migrations, installs), answer questions, settle debates, coach an agent that is stuck, pause or mute an agent, set independence, and grant the manager extra authority for a while (`authority grant …`).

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
SESSION     clock-in, next, checkpoint, wait, watch, listen, clock-out
SUBAGENTS   spawn T, spawn T --review
DELEGATION  delegate, task add|show|edit|list, plan import|check, route, assign, coach, skills, escalate, rule
WORK        start, submit, packet, review, cant, report, handoff, block, unblock, park, cancel, takeover, resume
FILES/GIT   claim, release, commit, unowned, snapshots, rollback
TALK        msg, reply, inbox, ack, sent, thread, consult, announce, ask, request-approval, approval
DEBATE      debate open|show|position|rebut|decide|advance|list
BREAK ROOM  break
HUMAN       approve, deny, answer, authority, autonomy, pause, unpause, recap
KNOWLEDGE   decide, context list|new|verify
OFFICE      init, sync, doctor, selftest, agent list|add|set, serve, board, log, render, gc, dispatch, mcp, uninstall
```

`node tools/agent-office/office.mjs help` prints full usage. The complete rules are in [`agent-office/assets/PROTOCOL.md`](agent-office/assets/PROTOCOL.md); per-app setup in [`references/setup.md`](agent-office/references/setup.md); fixes in [`references/troubleshooting.md`](agent-office/references/troubleshooting.md).

The same commands are available as 48 MCP tools: `node tools/agent-office/office.mjs mcp --family <agent>`.

## Limits

- **Tested with simulated sessions.** The listener, hooks and messages are tested by feeding them what each app sends. They have not been run inside a live Claude Code or Antigravity session yet. If something doesn't wake, run `doctor` and see [troubleshooting](agent-office/references/troubleshooting.md).
- An idle Antigravity chat wakes only while its `wait` is running. If the app was closed, open it and type `/office`.
- Hooks enforce scope only in apps that run them (Claude Code, Antigravity, Codex after you trust them). Elsewhere the git guards, review gates and the unowned-changes list catch problems before commit.
- A shell command can still write files a hook didn't see; the pre-commit guard and `unowned` catch these.
- State lives on one machine. Agents on different computers don't share an office.

## Uninstall

```bash
node tools/agent-office/office.mjs uninstall            # keeps state
node tools/agent-office/office.mjs uninstall --yes --purge
```

Removes only what the office installed.
