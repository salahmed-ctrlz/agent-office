# Troubleshooting

Start with `node tools/agent-office/office.mjs doctor` (add `--fix` for safe automatic fixes). Every error the tool prints ends with a `→` line giving the exact next command; follow it before improvising.

| Symptom | Cause | Fix |
|---|---|---|
| "Agent Office is not installed in this repo" | No `.agent-office/config.json` (new clone, or state deleted) | `node tools/agent-office/office.mjs init`. State is per machine; a fresh clone needs init once. |
| "Who are you? This command needs --as" | Missing `--as` | Add `--as <tool>` to every command. |
| "Your environment identifies you as X" | `OFFICE_AGENT` env says another tool | Use your own id. Never act as another agent. |
| "'claude' was already active" warning on clock-in | Another session uses the id, or the same session re-clocked | Second session: re-clock as `claude-2`. Same session: ignore. |
| Second session can't see work assigned to the first | It got `<tool>-2` | Work assigned to `codex` can be started by `codex-2` (same tool); doing tasks need `takeover` when the owner is away. |
| "Can't start: files are held" | Scope overlaps a doing/review task or a claim | Follow the printed options; if the holder is away, `takeover`. The manager should de-overlap scopes. |
| Claude Code edit "BLOCKED by agent-office" | File held by another agent, or unclaimed hotspot | Don't bypass. Claim (if free), message the holder, or block your task. |
| Stop hook keeps asking for a checkpoint | Files edited since last checkpoint | Run `checkpoint --note … --next …`, or `submit` if finished. Disable via `claude.stopGuard: false` only if it truly gets in the way. |
| "Verify failed" on submit | The task's verify command exited non-zero | Fix the code. If the command itself is wrong, the manager or creator edits it with `task edit --verify`. |
| "Snapshot skipped" warning | git couldn't build a snapshot (unusual repo state, huge untracked files) | Work continues without that snapshot; check `git status`. Ignore large build output via .gitignore. |
| "Office state is locked" | Another command running, or a crashed one left `.lock` | Wait a moment; locks older than 15s are broken automatically; or `doctor --fix`. |
| "Recovered from a corrupted X.json" | Interrupted write or manual edit | A backup `X.json.corrupt-…` is kept next to it; inspect if something is missing. |
| Commit refused by pre-commit | Agent commit includes files another active agent holds | Use `office commit`, which stages only your task's files. |
| Push refused by pre-push | Agent push without an approved, unused push approval | `request-approval --action push`; after the human approves, push once within 60 minutes. Humans pushing from their own terminal are not affected. |
| Push refused for the human | Your shell has `OFFICE_AGENT` set (for example inside an agent's terminal) | Push from a normal terminal, or `unset OFFICE_AGENT`. |
| Dashboard shows "disconnected" | `serve` stopped | Restart `serve`; the page reconnects automatically. |
| Dashboard port busy | Something else on 7420 | `serve` moves to the next free port automatically; or `--port 8800`. |
| Codex MCP tools missing | Project not trusted, or relative path not resolved | Trust the project; use the absolute script path in `.codex/config.toml`. |
| Antigravity ignores the protocol | Rule not loaded, or older version | Check `.agents/rules/agent-office.md` exists; tell it once: "clock in to the Agent Office per AGENTS.md". |
| Hooks not running with husky / core.hooksPath | init can't write into custom hook managers | Add the two lines init printed to your hook files. |
| Context file always STALE | Covered code changed after `verified` | Read the code, update the note, then `context verify <name>`. |
| Board clogged with old done tasks | Normal growth | `gc` archives done tasks older than 3 days beyond `doneVisible` (also runs automatically once a day on clock-in). |
| Agent "doesn't hear" a message | It isn't listening | See the two rows on waking below; check delivery with `sent`. |
| Message read but not acted on | Recipient saw it but didn't ack | Send with `--ack`; unacked messages repeat in their digests until acked. |
| `wait` returns immediately every time | There is already unread mail or new work for you | Handle what it printed; the next `wait` blocks. |
| Tool call timed out during `wait` | The tool's command timeout is shorter than the wait | Use `wait --timeout 120` (or whatever your tool allows) and loop. |
| `delegate` refuses the brief | Missing goal detail, scope, acceptance criteria or verify | Fill the listed gaps; `task add` accepts thin briefs but warns. |
| Manager can't approve something | Not granted, expired, never delegable, or its own request | `authority show`; the human grants with `authority grant … --for 8h`. |
| Everything says PAUSED | The human paused the office or that agent | Checkpoint and `wait`; the human resumes from the dashboard or `unpause`. |
| Phone shows "Not paired" | New token, cookie cleared, or 30 days passed | Scan the QR again from Control → Phone on the computer. |
| Phone can't reach the dashboard | Not started with `--phone`, different network, or firewall | `serve --phone`; same Wi-Fi; allow Node through the OS firewall; or use Tailscale. |
| Old project after upgrading the skill | Repo copy is older | From the skill: `office.mjs sync --dry-run`, then `sync`. Tasks and history are kept. |
| "belongs to the office itself" when editing | Agents may not edit `tools/agent-office/` or `.agent-office/` | Use office commands. To upgrade, the human runs `sync` from the skill. |
| doctor: office files edited locally | Someone changed a shipped file | `sync` from the skill restores it from the manifest. |
| `delegate` says "path not found" | A read-first file, npm script or verify script doesn't exist | Fix the brief: the agent would have built on a path that isn't there. New folders for new code are fine. |
| Submit refused: no changes in scope | Nothing changed in the task's files since it started | Do the work, or `submit --no-changes "why, and how you verified"`. |
| Review pass refused | Missing acceptance item numbers, or verify fails on the re-run | Check every item and pass `--checked 1,2,…`; if verify fails, request changes. |
| Subagent edits blocked "outside scope" | Subagents are fenced to their task's scope | It should `report --status needs-context`; widen the scope with `task edit --add-scope` if right. |
| Subagent's edits attributed to the parent | It didn't run `clock-in --as claude.sN` first | Use the exact `spawn` prompt; the first command binds the identity. |
| Claude Code not woken | Muted, listener not installed, `claude -p`, 20 wake-ups already this hour, or no turn finished yet in this session | `doctor` (look for "background listener"), `listen on --agent claude`, then send it any prompt once: the listener starts when a turn ends. |
| Antigravity not woken | No `wait` running, or it stopped at a permission prompt | Type `/office`; allowlist the office command in Antigravity's terminal settings. |
| "Another listener took over" | You started a second `wait` | Nothing to do: the newer one is listening. |
| Agents keep messaging each other | Disagreement, or politeness | `debate open`, or the manager decides. The loop guard stops wake-ups after 20 an hour. |
| A debate is stuck | A seat is away | `debate advance DB-001` (opener or manager, after the deadline), or decide it on the dashboard. |
| Not sure this machine works | | `selftest` runs the whole flow in a temporary repo. |
| Antigravity ignores hooks | Switched off, or a version without them | Settings → Customizations → Hooks. `/office`, git guards and review gates still apply. |
| Want it gone | | `uninstall` (dry run), then `uninstall --yes`; `--purge` also deletes state and the tool. |

Debug any unexpected error with `OFFICE_DEBUG=1` to print the stack trace.
