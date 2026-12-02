# Braid 0.3.16 release notes

The terminal shows what a person needs and keeps the bookkeeping one key away.

- **Review screen.** `/ask` and `/analyze` open a review that leads with the
  question, the agent and model, and the findings. Each finding shows what it
  quotes from the run, such as `Edit src/slugify.js` or `Bash npm test`. `p`
  sends a finding into the conversation, where it appears under the reviewed
  turn. `i` shows the receipt: source, analyst, model calls, tokens, cost and
  checks.
- **Tool cards.** A tool call reads `✓ Bash npm test` or
  `✓ Edit src/slugify.js`, with the command or workspace-relative path. Long
  runs of finished tools fold into `✓ N earlier tools`.
- **Status line.** It names the agent by product name, such as Claude Code or
  Codex, and where it runs. The names come from agent-interface.
- **Branches.** Forks are named main, branch 2, branch 3. The fork preview
  says what the branch keeps, and `/graph` titles turns, runs and analyses by
  what they hold.
- **Colours.** The theme takes its colours from the Tangle brand palette.
- **Reviews on uncapped profiles.** A review on a profile with no token caps,
  such as a default Claude Code profile, no longer refuses its own parallel
  sub-queries at the cost ceiling.
- **Dependencies.** tar 8.0.4 replaces tar 7.5.x (GHSA-25mm-r35j-6hgm).
