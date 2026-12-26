# Braid 0.3.42 release notes

Long turns stay readable while they run, and long answers arrive whole.

- **The screen keeps up on a busy machine.** Text now appears within about a third of a second. Before, it could lag 1.3 to 3.5 seconds. Keys answer in under a tenth of a second, instead of 0.4 to 0.7. Measured with 4,000 events in 40 seconds beside 8 busy processes on 8 cores; these are the values that 95 of 100 stay under.
- **An answer longer than 64 KB is no longer cut.** It used to stop in the middle of a word on screen, and the rest was missing from the saved conversation too. Text that an older version already cut is gone.
- **The answer after a lot of tool output is shown.** Tool output used to take all the room of a turn, and the answer went missing without a word. Tool output now stops at 384 KB and says "[truncated]".
- **Several Codex chats can work at once.** One open Codex chat no longer makes every other Codex turn on the same sign-in wait.
- **A finished turn is no longer shown as failed** when Codex had to reconnect to its model along the way, or when Pi summarised a long history.
- **When a provider refuses a Codex turn,** Braid still gets the reason, such as "overloaded" or "too many requests".

Known limits:

- One turn keeps at most 512 KB of text and tool output together. A longer text is still cut, and Braid doesn't say so yet.
- When a Claude Code subagent is woken by its own background command and then works for more than 10 seconds, the turn that waits for it can end while it still works.

Braid now installs [CLI Bridge 0.4.19](https://github.com/drewstone/cli-bridge/releases/tag/braid-0.4.19).

## Install or update

```sh
npm install --global @tangle-network/braid@0.3.42
braid
```
