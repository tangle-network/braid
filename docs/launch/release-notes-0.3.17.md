# Braid 0.3.17 release notes

`/ask` finishes on Claude Code through CLI Bridge, and on Codex.

- **Claude Code.** An investigation keeps a reply that runs past the requested token cap. The overrun is recorded. The cost ceiling covers the whole investigation, including its input, instead of one response plus a dollar.
- **Codex.** A Codex profile can run the analyst. The analyst still turns shell, read, and write off, and Codex now accepts that.
