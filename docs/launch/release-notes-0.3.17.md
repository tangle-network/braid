# Braid 0.3.17 release notes

`/ask` finishes on Claude Code through CLI Bridge, and on Codex. A finding you send now reaches the agent.

- **Claude Code.** An investigation keeps a reply that runs past the requested token cap. The overrun is recorded. The cost ceiling covers the whole investigation, including its input, instead of one response plus a dollar.
- **Codex.** A Codex profile can run the analyst. The analyst still turns shell, read, and write off, and Codex now accepts that.
- **Sent findings reach the agent.** A finding sent with `p` used to appear only in the transcript. The next turn now quotes it ahead of what you type, labelled as a review of earlier work, so the agent that answers sees it.
- **Tool cards through CLI Bridge.** Tool calls from a local CLI Bridge now read `✓ Bash npm test` or `✗ Bash npm test · failed`, with their target and outcome. They used to show only the tool name.
- **Command list.** Typing `/` lists only the commands this connection can run, in plain words: `ask` asks what a finished run proved, and `analyze` reviews a finished run.
- **Review screen.** A long finding wraps under its own text.
- **Correction to 0.3.16.** The 0.3.16 notes said `/runner codex` carries the conversation into a new Codex session. It does not yet: `/runner` admits the switch, but the new agent starts without the earlier conversation. `/fork --runner` does carry it.
