---
name: agent-office
description: Shared "office" that coordinates AI coding agents in one repo, across apps and models (Claude Code and its subagents, Antigravity, Codex, Cursor, any other tool or LLM). Agents clock in, hold the files they work on, checkpoint, hand off mid-task when usage runs out, delegate with checked briefs, listen for messages in the background, debate costly choices, hand back tasks that don't fit, and review each other against proof; the human stays in charge via a live dashboard, also on a phone. Use whenever the user wants several agents or models on one project, delegation to subagents or other apps, clocking in, handoffs, reviews, an agent dashboard, "pick up where Claude left off", upgrading or syncing Agent Office, or when a repo has tools/agent-office/ or an Agent Office section in AGENTS.md.
---

# Agent Office

A file-based coordination layer installed into a git repo. Every agent clocks in, works only inside its task's scope, checkpoints after each step, and submits for a review that checks proof, not claims. Any other agent, in any app, can resume from the last checkpoint. The human gets a live dashboard (desktop and phone) and an approval queue.

One zero-dependency Node 18+ script, `scripts/office.mjs` (CLI, MCP server, dashboard, hooks for Claude Code, Codex and the Antigravity CLI). In a repo it lives at `tools/agent-office/office.mjs`:

```
node tools/agent-office/office.mjs <command> --as <agent-id>
```

Pick the section that matches:

- Repo has no `tools/agent-office/` → **Install**
- Repo already has it → **Upgrade an existing project** first if its version is older, then **Working as an agent**
- Planning, delegating, using subagents → **Acting as manager** (and `assets/PROTOCOL.md` § 10)
- Something fails → `references/troubleshooting.md` · per-tool details → `references/setup.md`

## Install

1. Confirm a git repo (`git rev-parse --show-toplevel`); ask before `git init`.
2. Ask which agent apps the user works with if it isn't clear. The default is `claude,antigravity`; others: `codex, cursor, copilot, windsurf, kiro, cline, roo, gemini, opencode, amp, qwen, droid, aider`, or any name.
3. Preview, because init edits shared files: `node <skill-dir>/scripts/office.mjs init --tools claude,antigravity --dry-run`. Show the list; confirm.
4. `node <skill-dir>/scripts/office.mjs init --tools …`, then `node tools/agent-office/office.mjs doctor`; fix anything marked ✗; relay the printed manual steps.
5. Tell the user to commit the shared files, start the dashboard from their own terminal (`node tools/agent-office/office.mjs serve --open`, `--phone` for phone control), and in Antigravity type `/office` to clock in.

init writes only these, merging and never overwriting what it didn't write: `.agent-office/` (gitignored state), `tools/agent-office/` (+ `MANIFEST.json`), a marked block in `AGENTS.md`, `@AGENTS.md` in `CLAUDE.md`, the `/office` skill in `.claude/skills/office/` and `.agents/skills/office/`, hooks in `.claude/settings.json` (and `.agents/hooks.json`, `.codex/hooks.json` for those tools), an Antigravity rule, MCP entries, git `pre-commit`/`pre-push` guards (existing hooks chained), and `docs/agents/`.

## Upgrade an existing project

When `node tools/agent-office/office.mjs version` is older than this skill (`node <skill-dir>/scripts/office.mjs version`), or the user asks to upgrade, sync or refresh the office:

1. `node <skill-dir>/scripts/office.mjs sync --dry-run` and show the result (migrations, files, manual steps).
2. On go: `node <skill-dir>/scripts/office.mjs sync`. It migrates state (tasks, checkpoints, messages and history kept), merges new config defaults, refreshes only its own marked blocks, skills and hooks, restores office files an agent edited (checksum manifest), and refuses to downgrade.
3. `doctor`, then ask the user to commit the changed shared files. Sync is idempotent and refuses to run from an agent's shell without `--force`, so a human approves it.

## Working as an agent

In Claude Code the SessionStart hook clocks you in and tells you your id. Elsewhere run `clock-in --as <id>` (in Antigravity the `/office` skill does it). Then:

1. Do what `clock-in` / `next` says. Never start unrelated work. Never write your own status files, task lists or coordination scripts; never edit `tools/agent-office/` or `.agent-office/` (hooks block it).
2. Edit only your task's scope or files you `claim`. Held by someone else: don't edit; `consult --to <holder>` or `block`.
3. `checkpoint --note "what is now true" --next "exact next step"` after every meaningful step.
4. **Proof, not claims.** Name no file, function, package, version or command you haven't read or run this session. Unsure: `report --status needs-context`. Not a good fit: `cant T-004 --why "…"`. Finish with `submit` (runs verify; a "done" with no changes in scope is refused; add `--concerns` if worried).
5. **Reviewing:** `packet T` first, read the real diff, run verify yourself, then `review T --spec pass|fail --quality pass|fail --checked <every item number> --notes "evidence per item"`. The office re-runs verify and rejects a pass that fails it.
6. Messages arrive between tool calls and in every command's output. Idle or waiting: in Claude Code just end your turn (a background listener wakes you); elsewhere run `wait --as <id>` in the background. Answer with `reply M-… "…"`. PAUSED: stop editing, checkpoint, stop.
7. Push, deploy, migrations, installs, secrets: `request-approval --action … --detail "exact command"`. Commit only with `commit --as <id> -m "…"` (attribution goes to git notes, never the message).

## Acting as manager

The manager (default `claude`) turns the goal into tasks a stranger can start cold. `delegate` refuses thin briefs and invented paths (missing `--read` files, npm scripts package.json doesn't define, `|| true` verify commands):

```
node tools/agent-office/office.mjs delegate --as claude --title "Add OTP login" \
  --goal "Email one-time-code login: request and verify endpoints, codes expire after 5 minutes, stored hashed" \
  --context "Password login exists in src/auth/login.ts; OTP replaces it for new users" \
  --scope "src/auth/**" --read "src/auth/login.ts" \
  --accept "request sends a code;valid code logs in;expired or reused code rejected" --verify "npm test" \
  --constraints "don't change the users table;keep password login working" \
  --deliverable "endpoints added, how expiry is enforced, anything left out" --effort M --area backend/auth --risk normal
```

**Where each task goes:**

- **A Claude subagent (same Claude Code session, no other app needed):** `spawn T-004 --as claude [--model sonnet]` gives it its own identity (`claude.s1`) and prints a prompt; launch your Agent/Task tool with exactly that prompt. Hooks fence it to the task's scope and stop it returning with the task open. Its report is a claim: read `packet T-004`, then review yourself or `spawn T-004 --review` for an independent reviewer subagent. Use for parallel, well-scoped work and for fresh-context reviews.
- **Another app (Antigravity, Codex…):** `assign T --to antigravity` (or `--assign auto`). It picks the task up when the human opens it and types `/office`; if the app's session is already open it sees the assignment at its next command or `wait`. Idle Claude Code sessions wake up by themselves when work, a reply or a review lands.
- **Many tasks:** `plan import plan.md` (`## Title` + `key: value` lines, `depends: #1`), then `plan check` for collisions and thin briefs. take-lead plans import directly (`plan_check.py <repo> office`); their task ids are kept, and finishing one tells the manager which `plan_check.py set … done` to run.
- **Routing:** `route T` explains the ranking (area ownership, strengths, trust vs risk, availability, queue, cost). Translations and UI copy usually fit Antigravity/Gemini; backend, data, security and reviews fit Claude.
- Reviews are two-stage; after 3 rounds of changes `escalate`; after 5 the human is alerted. An agent that says `cant`: answer quickly with `coach T --guide "…" | --to <agent> | --take`. Ask agents to describe themselves once (`skills set --best … --avoid …`); the review record refines routing from there. Record rulings with `rule "…" --why … --cost …`.

## Collaborating

- **Talk:** `msg --type question|request|proposal|objection|blocker|info|thanks`, then `reply`. The ask first, then up to three facts. Object with a reason and an alternative.
- **Debate** choices that are costly to undo: `debate open` → blind `position` → one `rebut` each → `decide`. PROTOCOL § 22.
- **Independence:** the human sets `autonomy guided|balanced|independent`. Never covers push, deploy, migrations, deletes, installs or secrets.
- **Break room:** `break`. Optional small talk between tasks; never instructions.
- **For the human:** `recap --since 24h` sums up what happened; `selftest` checks this machine in a temporary repo.

## Working alongside other skills

Agent Office owns live state (who holds what, checkpoints, messages, reviews); planning skills such as take-lead own the plan, decisions and pack. It never edits outside its marked blocks and its own files, chains existing git hooks, never touches `commit-msg`, keeps AI attribution out of commit messages (git notes), and makes no network calls. If a project skill named `office` already exists and isn't ours, init leaves it and says so.

## Guarantees and limits (state them honestly)

Enforced by tooling: atomic file holds, scope fences, one task per agent, dependencies, trust vs risk, complete and path-checked briefs for `delegate`/`spawn`, no self-review, verify before review and again at pass, every acceptance item checked, empty-diff "done" refused, proof flags (skipped tests, suppressed lints, empty catches, deleted tests, changed thresholds), human-only decisions unless granted, pause, protected office files, agent pushes need approval, secret redaction. Hooks enforce edits in Claude Code (including subagents), Codex and Antigravity.

Not enforceable: anything an app without hooks does before the git guards, review gates and the unowned-changes list catch it. An idle Antigravity chat wakes only while its background `wait` is running; if the app closes or the command is stopped, open it and type `/office`. The background listener needs a Claude Code version with `asyncRewake` hooks. Blind debate positions are hidden by the commands, not encrypted: an agent that reads `.agent-office/` directly breaks the rules. State is per machine.
