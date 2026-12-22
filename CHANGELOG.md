# Changelog

## 4.0.0 (2026-12-22)

- **Background listening.** Idle Claude Code sessions wake up when a message, task, review or answer arrives, on Windows too. Antigravity listens with one long `wait` in the background. Loop guard, one listener per agent, Mute.
- **Typed messages.** `msg --type question|request|proposal|objection|blocker|info|thanks` and `reply`; open questions are tracked and pointed out after 20 minutes; repeated messages are refused.
- **Debates.** Blind positions, one reply each, evidence needed to change sides, a named decider, result saved as a decision.
- **Better matching.** Routing uses strengths, things an agent would rather avoid, and its review record per kind of work.
- **"Not for me."** `cant` hands a task back to the manager, who answers with `coach`.
- **Independence levels.** `autonomy guided|balanced|independent`.
- **Break room**, with gripes the human can turn into tasks.
- **Dashboard.** Conversations with replies and open questions, debates, break room, independence switch, review records.
- `recap`, `selftest`, model shown per agent, cleaner `uninstall`.
- Fixed: `wait` no longer ends because of a read receipt.

Upgrade a project with `sync`; tasks, checkpoints and messages are kept.

## 3.0.0 (2026-12-07)

- Subagents with their own identity, proof gates, in-place upgrades, hooks for Claude Code, Codex and Antigravity.
