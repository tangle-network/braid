# Braid 0.3.40 release notes

An agent keeps its memory when its runner stops. If Claude Code or Codex exits, is killed, hits a usage limit or goes down with the Bridge, your next message continues the same session with everything said before.

- Before, that message started a fresh session without the earlier turns.
- After a cancelled turn, or when the runner no longer has the session, the next message still starts fresh, and Braid says so.

Commands keep what you type:

- An apostrophe no longer breaks a command: `/reject don't do that` works.
- `/automate create {JSON}` and `/fork --confidential {JSON}` keep their quotes.
- `/reject` with text now says that the agent did not get the text, so you can send it as a message.

Braid now installs CLI Bridge 0.4.15: 0.4.13 plus the session fix (cli-bridge #606 and #608).

## Install or update

```sh
npm install --global @tangle-network/braid@0.3.40
braid
```
