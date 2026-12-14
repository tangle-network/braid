# Braid 0.3.27 release notes

A new machine reaches its first OpenCode answer without waiting a minute or more for OpenCode to install its own plugin package. Braid installs CLI Bridge 0.4.5.

## First answer

- **Setup's confirm no longer stalls on a clean machine.** On Braid 0.3.25, `braid` to the first answer on a clean machine with the keyless OpenCode route took 84 s (79.1 and 89.5 s), and 65 to 72 s of it was the confirm step. That step runs one OpenCode turn, and OpenCode would not start it until it had installed `@opencode-ai/plugin` into each config directory it loads; the Bridge gives every turn a plugin and a fresh private config directory, and OpenCode's installer took about 100 s per directory cold. CLI Bridge 0.4.5 installs the package once with npm, the files OpenCode writes there itself, and links each turn to that install (cli-bridge #528). The same turn from a new machine's home took 207.8 s before and passes in under 60 s now, two turns and the one install included.
- **Later turns skip it too.** Every OpenCode turn got a fresh private config directory, so each one could repeat the install; now each links to the one install.

## Also in CLI Bridge 0.4.5

- An operator can make the Bridge answer a retained runner's prompts itself with `BRIDGE_INTERACTION_POLICY` (`unattended-allow`, `unattended-deny`) (cli-bridge #527).
- OpenCode keeps a profile's replacement system prompt on a text-only turn (cli-bridge #502).
- Concurrent credential seeding into one sandbox root is serialized (cli-bridge #525).

## Known issues

- If npm is missing or cannot reach its registry, the Bridge leaves OpenCode to install the package itself, as before, and the first OpenCode turn on a clean machine waits for it.
- A release's first-turn check can stall when OpenCode's free model does not answer; 0.3.26 passed on its second attempt, and the fix is open (board #11489).
