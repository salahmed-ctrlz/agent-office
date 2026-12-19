# Agent Office Protocol

Several AI agents work in this repo: Claude Code, Antigravity, Codex, Gemini, or several sessions of the same tool. They switch mid-task when one runs out of usage. This protocol is how they avoid overwriting each other, never lose work, and never guess.

Everything runs through one command (or the matching `office_*` MCP tools):

```
node tools/agent-office/office.mjs <command> --as <your-id>
```

Your id is your tool name: `claude`, `antigravity`, `codex`, `gemini`. A second simultaneous session of the same tool is `claude-2`, `codex-2`, and so on. Always pass `--as`. Claude Code is clocked in automatically and told its id at session start.

## Contents

1. Roles
2. The task lifecycle
3. Session rules (every agent, every time)
4. Traffic control: who may touch which file
5. Scenario playbook
6. Checkpoints that make takeover easy
7. Reviews and "done"
8. Git: commits, pushes, rollbacks
9. Knowledge: decisions and context files
10. The manager's job: delegation
11. Headless runs
12. What the tools enforce, and what only you can
13. Talking and listening without wasting tokens
14. Reporting status honestly
15. The human's authority, pause, and phone control
16. Joining the office as a new agent
17. Claude subagents
18. Proof, not claims (anti-hallucination rules)
19. One fixed interface

---

## 1. Roles

**Human.** The boss. Answers questions, approves protected actions (push, deploy, migrations, deletes, installs), confirms done for high-risk or unverified work, and can override anything. Uses the dashboard (`serve`) or `--as human` commands from a terminal.

**Manager** (set in config, usually `claude`). Splits work into session-sized tasks with complete briefs, routes them, assigns reviewers, escalates struggling work, unblocks people, records decisions and rulings. Any session of the manager's tool can act as manager. It decides things that belong to the human only when the human grants that specific authority (section 15).

**Workers.** Everyone else, and the manager when it takes a task. Work only on what they are given.

**Trust levels** (set by the human): `high` may take any task; `normal` may take low and normal risk; `low` (every newly added agent starts here) may take only low-risk tasks and cannot review normal-risk work. The tools enforce this.

## 2. The task lifecycle

```
todo (Inbox) → doing → review → done
         ↘ blocked ↗      ↘ (changes requested) → doing
```

- **todo**: created, maybe assigned. Cannot start without a scope and with open dependencies.
- **doing**: one agent owns it and holds every file in its scope.
- **review**: verify passed (or evidence given). Files stay held until the review finishes.
- **blocked**: waiting on something. Files are released so nobody is stuck behind you.
- **done**: a different agent or the human passed the review. High-risk or unverified work also needs the human's confirmation.

One agent has at most one task in `doing`.

## 3. Session rules

1. **Clock in first.** `clock-in --as <id>`. Read what it prints and do that. `next --as <id>` prints it again any time.
2. **Never start unrelated work.** If you have nothing assigned: tell the manager you are free (`msg --to manager "free"`), or take an unassigned task `next` says fits you.
3. **Edit only your scope** (the task's files plus your claims). Anything else: `claim` first.
4. **Checkpoint after every meaningful step.** A step is roughly "one thing you could describe in a sentence": an endpoint added, a component built, tests written, a bug found. You can be cut off at any moment without warning; an unrecorded step is lost context for the next agent.
5. **Read tool output.** Checkpoint and next return messages, conflicts, reassignments and answers. If it says your task was reassigned, stop working on it.
6. **Ask, don't guess.** Unclear requirement, product decision, missing credential: `ask "…"`. Continue other parts while you wait, or block the task.
7. **Leave others' work alone.** Never revert, reformat, or "clean up" files you don't hold. Unowned changes are usually the human's edits.
8. **End properly.** Done: `submit`. Out of usage soon: `checkpoint --low-usage`. Stopping for now: `clock-out --note … --next …`.

## 4. Traffic control

**Rule 1. Scope before work.** Every task declares the files it will touch (`--scope "src/auth/**,src/lib/session.ts"`). `start` refuses tasks without scope and tasks whose scope overlaps files someone else holds. Most conflicts are prevented here, at planning time, not discovered at edit time.

**Rule 2. Holding is automatic and atomic.** Starting a task holds its scope. `claim` holds extra files. All state changes go through one lock, so two agents can never both believe they hold the same file.

**Rule 3. A file you need is held by someone else.**
- Do not edit it. Not "just one line".
- Do the other parts of your task first.
- Tell the holder what you need: `msg --to <holder> "need X exported from src/lib/date.ts for T-012"`.
- If you truly cannot continue: `block <task> --reason "waiting on <holder> for <file>"`, then `next` for other work.
- Never loop waiting. Waiting burns your usage and helps nobody.

**Rule 4. The holder is away** (stale heartbeat, clocked out, or low on usage). Their task is orphaned. Take it over with `takeover <task>`, which transfers the task and its files to you and prints the resume brief. Prefer orphans the manager routed to you.

**Rule 5. You need a file outside your scope.** `claim <file>`. If it is free, it is granted and added to your task's scope (logged). If held, see rule 3.

**Rule 6. Hotspot files** (package manifests and lockfiles, migrations, env files, tsconfig, CI, deploy config; the list is in config). Everyone needs them, so: one holder at a time, claim explicitly before editing (Claude Code is blocked until it does), keep the change small, release soon. Installing packages is a protected action: request approval, one agent installs.

**Rule 7. Conflicting decisions.** If your work contradicts `docs/agents/DECISIONS.md` or another agent's approach, `ask` the human. Never resolve it silently.

**Rule 8. Protected actions** (push, force-push, deploy, migration, delete, install, rewrite-history, drop-data, secrets): `request-approval --action <a> --detail "<exact command and effect>"`. Do not run it until approved.

**Rule 9. Unowned changes** (changed files no task or claim covers) are presumed to be the human's. Never revert them. If they are yours, `claim` them.

## 5. Scenario playbook

**You open an agent and the previous one was cut off mid-task.** Clock in. If the task was yours (same tool coming back), `next` shows CONTINUE with the brief. If it was another agent's, `next` lists it as orphaned: `takeover <task>`. Then read the brief: plan, last checkpoint, "Next", gotchas, and the git changes made after the last checkpoint (work the previous agent did but never recorded). Check those files before continuing at "Next".

**Two agents need the same file at the same time.** The first one to start or claim holds it. The second gets a clear refusal with options (rule 3). The manager should have split scopes to avoid this; tell the manager if it keeps happening.

**Your task turns out bigger than planned.** Checkpoint, then message the manager: "T-007 is really two tasks: A and B". The manager splits it (`task add` with `--depends`) and narrows your scope with `task edit`. Small tasks survive cutoffs; huge ones don't.

**Your scope is wrong** (you need different files). `claim` the extra files, or ask the creator/manager to `task edit <task> --add-scope …`. Don't edit outside scope "because it is faster".

**Verify fails.** The task stays with you. Fix and submit again. If the verify command itself is broken or flaky, say so in a checkpoint gotcha and ask the manager or human to fix it; don't weaken tests to pass.

**Review asks for changes.** The task comes back to you (doing) with notes. Address them, checkpoint, submit again. If you are away, anyone may take it over.

**You were away and someone took over your task.** Your next checkpoint or clock-in tells you. Stop working on it, don't fight over it. Run `next`.

**A dependency isn't done.** `start` refuses. Do other work; the manager can reorder or drop the dependency.

**The manager is offline.** Work continues: assigned tasks proceed, routing rules suggest who fits unassigned tasks, and agents may take unassigned low/normal-risk tasks that fit them. High-risk tasks wait for the manager or human.

**Two sessions of the same tool.** The second one uses `<tool>-2`. Claude Code picks this automatically. If you clock in and are warned your id is already active in another session, re-clock as `<tool>-2`.

**You're about to run out of usage.** `checkpoint --low-usage --note "…" --next "…"` and stop. The manager is told, and the task becomes available for takeover.

**The human edited files by hand.** They show as unowned changes. Leave them. If they are inside your scope, work with them, not against them, and mention it in your next checkpoint.

**You discover a secret in code or output.** Never paste it into notes or messages (the tools redact common patterns, but don't rely on it). Tell the human with `ask`.

**A git merge conflict or broken repo state.** Stop. Don't force anything. `ask` the human with the exact state (`git status` output).

**Something went wrong in your task's files.** `snapshots <task>` lists checkpoint snapshots. `rollback <task> --to N` shows a dry run of restoring only your task's files; add `--yes` to apply (a safety snapshot is taken first, so it can be undone). Tell the human when you roll back.

## 6. Checkpoints that make takeover easy

A good checkpoint lets a different, possibly weaker model continue with zero context:

```
office checkpoint --as claude \
  --note "Added POST /auth/otp/verify; codes expire after 5 min; stored hashed in otp_codes" \
  --next "Write tests in src/auth/otp.test.ts for expired and reused codes" \
  --done 2 --gotcha "rate limiter is per-IP in dev, per-user in prod"
```

- **--note**: what is now true, concretely (names, files, behaviour). Not "worked on auth".
- **--next**: the exact next action. A command, a file and function, a test to write.
- **--plan** once, early: 3 to 7 steps. Mark with `--done N`. A plan turns a takeover from archaeology into a checklist.
- **--gotcha**: traps you hit that the code doesn't make obvious.
- Each checkpoint stores a git snapshot, records which in-scope files changed, and flags files you changed outside any scope.

## 7. Reviews and done

- `submit` runs the task's verify command. Failing verify never reaches review.
- No verify command? `submit --evidence "what you ran and saw"`. That evidence is marked unverified and the human must confirm done.
- A reviewer is picked automatically (another agent with enough trust, preferring active ones), or by the manager. Nobody reviews their own work.
- `submit` refuses a task with no changes in its scope since it started (say why with `--no-changes "…"` when nothing needed changing), scans the diff for proof flags, and writes a review packet.
- Review means: `packet <task>` (goal, numbered acceptance items, verify command and the author's run, changed files, proof flags), read the real diff, run verify yourself, then `review <task> --spec pass|fail --quality pass|fail --checked 1,2,3 --notes "evidence per item"`. A pass must list every acceptance item; the office re-runs verify and rejects the pass if it fails. "Changes" needs concrete notes.
- High-risk work and unverified evidence go to the human after the review passes.

## 8. Git

- **Commit** only with `commit --as <id> -m "…"`. It stages only changed files in your scope and claims, commits only those paths (other agents' staged work is untouched), and records who did it in a git note (`git notes --ref=agent-office show <sha>`), never in the commit message, so planning skills that forbid AI attribution in commits (take-lead) stay satisfied. The pre-commit guard blocks agent commits that include files another active agent holds.
- **Push** is the human's decision. Request it (`request-approval --action push --detail "git push origin feat/otp"`). Once approved, one push is allowed within 60 minutes; the pre-push guard blocks agent pushes otherwise.
- Never force-push, rebase shared branches, reset, or rewrite history.
- Snapshots live under `refs/agent-office/` and never touch your branches or index.

## 9. Knowledge

**Decisions** (`docs/agents/DECISIONS.md`, committed). Durable choices with reasons: "Authorization lives in Supabase RLS, not API code. Why: one source of truth." Read before architectural work. Add with `decide "…" --why "…" --area …`. To change one, add a new decision with `--supersedes D-00X`; everyone is notified.

**Context shelf** (`docs/agents/context/*.md`, committed). Short, verified notes about one area: how it works, the non-obvious rules, key files. Each declares the code it covers and when it was verified. When that code changes, it is flagged STALE in briefs and on the dashboard. Rule: **trust the code over a stale note**, and if you changed the covered code, update the note and `context verify` it. Keep notes short; an accurate page beats an outdated chapter.

## 10. The manager's job: delegation

Good delegation is most of the speed. A worker, often a different model with zero context, must be able to start from the brief alone.

**Brief standard** (`delegate` refuses briefs missing the essentials; `task add` warns):

| Field | What to write |
|---|---|
| `--title` | Short, specific |
| `--goal` | What and why, for someone with zero context (40+ characters) |
| `--context` | Where it fits: what was built before, what depends on it |
| `--read` | Files to read first |
| `--scope` | The exact globs it may edit. Narrow. Never repo-wide |
| `--constraints` | What NOT to do: "don't change the public API", "tests only" |
| `--accept` | Checkable criteria, separated by `;` |
| `--verify` | A command that proves it works |
| `--deliverable` | What to report back: "list of keys translated + ambiguous ones" |
| `--effort` | S (minutes) or M (one session). L means split it |
| `--area`, `--tags`, `--risk`, `--depends` | Routing, trust gating, ordering |

**One problem domain per task.** Independent work runs in parallel only when scopes don't overlap; shared files mean sequence them with `--depends`.

**Batch planning.** Write a plan file and import it: `plan import plan.md --assign auto`. Markdown format: one `## Title` per task followed by `key: value` lines (`goal:`, `scope:`, `accept:`, `verify:`, `constraints:`, `effort:`, `area:`, `depends: #1` for the first task in the file). `plan check` flags overlapping tasks that could collide and briefs that are incomplete. Output from planning skills (takelead and similar) maps directly onto this format.

**Routing.** `route T` ranks agents: the one that built the area keeps its follow-ups, strengths match tags and area, trust gates risk, busy or queued or low-usage agents are penalised, cheap agents are preferred for small low-risk work and premium agents for high risk. Override with judgment when you know better.

**Reviews and escalation.** Every task gets a two-stage review: spec (each acceptance item met, nothing extra) then quality (readable, tested, in scope). After 3 rounds of requested changes you are asked to `escalate` to a stronger agent; after 5 the human is alerted. Escalating resets the round counter.

**Rulings.** When you settle an ambiguity or a conflict, record it so nobody relitigates it: `rule "Use UTC everywhere in OTP" --why "server and DB disagree otherwise" --cost "if wrong, a migration to local time"`. Rulings land in DECISIONS.md.

**Watch** `next` (manager section): unrouted tasks, reviews without reviewers, blocked work, low-usage agents, orphans, and decisions the human delegated to you.

## 11. Headless runs (optional)

`dispatch` (human-started) watches the board and launches agents in non-interactive mode when they have work and are not in a session: continue a task, start an assigned one, review, or (for the manager) route. It is opt-in per agent because every run spends that tool's usage, has hourly caps and a maximum run time, and logs to `.agent-office/runs/`. Headless agents follow the same protocol and can never push, deploy or migrate: those wait for the human.

## 12. What the tools enforce, and what only you can

Enforced: file holds and conflicts on start/claim/takeover/scope edits, one task per agent, dependencies, trust versus risk, path-checked briefs, no self-review, verify before review and again at pass, every acceptance item checked, empty "done" refused, proof flags, human confirmation for high-risk/unverified done, commit only your files, agent pushes need approval, office files protected. Edit hooks (held files, hotspots, pause, subagent scope, office files) run in Claude Code including its subagents, Codex and the Antigravity CLI; Claude Code also blocks ending a turn with unrecorded edits or unread urgent mail.

Not enforceable by tooling: an agent editing files directly in an app without hooks (the Antigravity app and IDE today), skipping checkpoints, or writing vague notes. These depend on you following this protocol. Agents that skip it show up on the dashboard (no checkpoints, unowned changes, verify failures, review changes requested) and lose trust.

## 13. Talking and listening without wasting tokens

Messages live in the office, not in anyone's context, until they are delivered as a short digest.

- **Priorities.** `--urgent` interrupts (Claude Code receives it right after its current tool call; the Stop hook won't let it end a turn with urgent mail unread). Normal arrives at the next office command. `--fyi` never interrupts and needs no reply. Messages from the human are always urgent and take priority over current work.
- **Receipts.** Add `--ack` when you need to know it was acted on. The recipient runs `ack M-…` after acting. Senders see "read by" and "acked by" in their next digest, or any time with `sent`.
- **Threads.** Messages about a task carry its id; `thread T-…` shows the conversation with checkpoints and reviews in order.
- **Ask a peer.** `consult --to <agent> "question"` sends an ack-required question. Continue other work, or listen for the reply.
- **Listen instead of polling.** `wait --as <id>` blocks inside the shell and costs no tokens while blocked. It returns as soon as something addressed to you arrives (message, assignment, review request, delegated decision, resume) or after the timeout (default 9 minutes), with a compact digest. Handle it, then `wait` again. When you start waiting with no task, the manager gets one fyi that you are free.
- **Wake-ups** (Claude Code): an idle Claude Code session is woken through its own inbox socket when work, a review request, an answer or an urgent message lands for it, at most once every 20 seconds. The session's inbound settings decide whether it accepts. On native Windows this is unavailable and messages arrive at the next tool call.
- **Watch** (any agent or terminal): `watch --as <id>` prints one line per new message or work item. In Claude Code, run it under a monitor to get events while working.
- **Listen mode** (Claude Code): `listen on --as claude --for 2h` (or the human from the dashboard) makes the Stop hook keep an idle Claude waiting instead of ending, so it reacts to new work for hours at a cost of a few hundred tokens per wake-up. Esc interrupts it any time.
- **Digests are capped** (a few messages, 500 characters each); the rest is one command away (`inbox`).

## 14. Reporting status honestly

Borrowed from proven subagent workflows: workers say exactly where they stand instead of guessing.

| Situation | Command |
|---|---|
| Finished, verified | `submit` |
| Finished, but something worries you | `submit --concerns "…"` (the reviewer and manager see it) |
| Missing information | `report --status needs-context --note "what exactly you need"` (goes to the task's creator with ack) |
| Beyond your ability | `report --status too-hard --note "…"`, checkpoint, stop (the manager escalates) |
| Waiting on something external | `report --status blocked --note "…"` |

Bad work is worse than no work. Escalating is never penalised.

## 15. The human's authority, pause, and phone control

By default the human decides every question and every protected action. The human can grant the manager specific powers, optionally for a time window (`authority grant answer-questions,approve-install --for 8h`, or toggles in the dashboard's Control tab): answer-questions, approve-done, approve-install, approve-push, approve-deploy, approve-migration, approve-delete, approve-rollback, manage-agents. Granted items are routed to the manager, who decides them with `approve`, `deny` or `answer`. The human still sees everything and can decide first. Never delegable: force-push, history rewrites, dropping data, secrets, and anything the manager requested itself.

**Pause.** The human can pause one agent or the whole office (dashboard or `pause`). Paused agents: Claude Code edits are blocked immediately; every agent's next office command says PAUSED; start, claim, submit, commit and takeover refuse. Checkpoint what you have and `wait`; you'll be woken on resume.

**Phone.** `serve --phone` shows a QR code; scanning it pairs the phone for 30 days (survives restarts). The phone gets the full dashboard: approve, deny, answer, message, pause, assign, review, create tasks, toggle authority.

## 16. Joining the office as a new agent

Any tool or model can join. Pick a short lowercase name (`cursor`, `qwen`, `mylocal-llm`), read AGENTS.md and this file, then `clock-in --as <name>`. New agents start with trust low (low-risk tasks only) until the human raises it with `agent set <name> --trust normal`. The human or manager can register you ahead of time: `agent add <name> --tool <tool> --strengths a,b --cost low|standard|premium`.

## 17. Claude subagents

A Claude Code session can hand a task to a fresh subagent inside the same app. `spawn T-004 --as claude [--model sonnet]` assigns the task to a new identity (`claude.s1`) and prints the exact prompt; the lead launches its Agent/Task tool with that prompt unchanged. The subagent's first command binds its tool calls to that identity, so hooks fence it to the task's scope, block edits to anything else, and stop it returning with the task still open. It reports in the fixed shape (status, changed, accept per item, verify, not verified). Subagents cannot spawn subagents or use manager powers. `spawn T-004 --review` creates an independent reviewer subagent (`claude.r1`) that reads the packet, runs verify and records the verdict itself. Other apps' agents (Antigravity…) are not subagents: assign them the task.

## 18. Proof, not claims

1. Nothing is named unseen: no file, function, package, version, flag or command you haven't read or run this session. Briefs are checked for missing read-first files, npm scripts package.json doesn't define, verify scripts that don't exist, and verify commands that can't fail (`|| true`, `exit 0`, `--passWithNoTests`).
2. A report is a claim. A worker's "done" is accepted only after the reviewer (a different identity) reads the diff, the office re-runs verify, and every acceptance item is confirmed with evidence.
3. Proof flags in the packet (skipped or narrowed tests, suppressed lint or types, empty catch blocks, new TODOs, assertions that cannot fail, deleted tests, changed coverage thresholds) each need a justification before a pass.
4. `needs-context`, `too-hard` and `blocked` are successful reports. A confident guess is the only failing one.

## 19. One fixed interface

Every agent uses the same commands, loaded the same way every time: the `/office` skill (`.claude/skills/office/`, `.agents/skills/office/`), the AGENTS.md block, and the SessionStart context. Agents never write their own status files, trackers or coordination scripts, and never edit `tools/agent-office/` or `.agent-office/` (hooks block it; `sync` restores edited office files from the manifest). The human upgrades the office in place by calling the skill: `sync`.

