# Braid 0.3.39 release notes

A conversation now goes on after its last turn failed, for example at a usage limit.

- Send your next message as usual. Braid does not send the failed message again.
- With the CLI Bridge that Braid installs, the next message starts a fresh runner session without the earlier turns, and Braid says so.
- When Braid loses track of a run, it now says that it cannot tell whether the turn finished, to check what changed before repeating it, and that `/reconcile` or `/new` moves on.
- `/reconcile` on a run that is still working now follows it to its end. Before, the conversation stayed stuck.

CLI Bridge stays at 0.4.13.

## Install or update

```sh
npm install --global @tangle-network/braid@0.3.39
braid
```
