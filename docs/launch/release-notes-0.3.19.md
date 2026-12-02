# Braid 0.3.19 release notes

The terminal shows what you did and what happens next, in plain words, without ids or bookkeeping.

- **Fork preview.** `/fork` says what the new branch keeps: `New branch: branch 2 · from main`, `Keeps the 2 messages so far`, `Same agent: Claude Code · sonnet`, `Shares the project files`. A line about the agent, profile or connection appears only when the fork changes it. `i` or Ctrl+E shows the full plan.
- **Branch in the status line.** Off main, the status line names the branch at every width, such as `… · local · branch 2`.
- **`/graph` shows the conversation's shape.** The default view lists branches, turns titled by the message that started them, reviews, and where each branch starts (`branch 2 · from main after "…"`). Runs, execution environments and relation labels move into a turn's details (Enter); `d` shows the full graph.
- **Sending a finding.** The `p` picker takes the whole review panel and shows each finding in full with its citation, so nothing from the review shows through.
- **Sent findings in the transcript.** The next message shows `› Review finding`, the finding as an indented quote, then what you typed. The agent receives the same text as before.
- **Tool names.** Cards and citations use one casing across agents, so OpenCode's tools read `Edit` and `Bash` like Claude Code's.
- **Paths in failed tools.** A failed tool's error shows workspace paths relative (`'src'`) and your home directory as `~`.
- **Codex reviews.** agent-eval 2.0.48 prices the served Codex model, so a Codex route through CLI Bridge enforces its cost ceiling, and `/ask` sends Codex the findings schema so its review comes back as structured findings.
