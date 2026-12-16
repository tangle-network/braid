# Braid 0.3.34 release notes

This release carries everything in the [0.3.33 notes](release-notes-0.3.33.md).

Braid now installs CLI Bridge 0.4.11 (the `braid-0.4.11` asset, cli-bridge c47365d1: main a9f7b3c1 plus its version) and compiles in agent-provider-cli-bridge 2.0.43 and agent-interface 5.10.53. It still compiles in agent-runtime 15.0.16.

## Bridge start

- **The Bridge Braid starts answers sooner** (CLI Bridge #573 and #574, board #11641).
  - The Bridge now starts from compiled JavaScript and keeps its sessions in Node's built-in `node:sqlite` (#573). Each start used to compile about 200 TypeScript files through tsx and esbuild.
  - Its `/health` is now a liveness answer that starts no runner probe (#574). Probes still run for the model list, for admission and for a readiness read.
  - A cold Bridge start, from spawn to its first `/health` answer, went from 3.41 to 1.22 s at the median and from 4.34 to 1.48 s at p95 (10 fresh Tangle Sandboxes each, Braid's launch environment; climb rows `cli-bridge-start-sandbox-20261216-after-573` and `-after-574`). With #573 alone it was 1.58 and 2.63 s.
  - The installed Bridge went from 66.8 to 29.0 MB: it no longer installs tsx, esbuild or better-sqlite3.
  - A Bridge restarted on the same data directory within 30 s reuses the runner versions it measured, instead of running each runner's `--version` again (#574).
- **Setup and connection checks read the Bridge's measured readiness, `GET /health?ready=1`.** On a cold Bridge, plain `/health` now reports a runner that no probe has reached as `unknown`, which setup read as a malformed answer: it lost the ready route it would have preselected. First-run setup, each connection refresh and the live proofs now ask `?ready=1`. A Bridge older than 0.4.11 ignores the query and answers as before.
- **Also from CLI Bridge 0.4.10, which no Braid release shipped:**
  - A long reasoning part no longer stalls the Bridge's status reads and stream (#555).
  - A retained OpenCode turn whose provider asks for a long retry wait fails `upstream_unavailable` with the provider's message and reset time, where it used to hang (#564).
  - OpenCode graph turns honor JSON response mode (#570).
  - A retained native turn keeps host-authorized tool access without a coordination bearer (#571).
  - OpenCode plugin setup finishes before a home is released (#572).

## Runtime packages

- **agent-provider-cli-bridge 2.0.43.** A Sandbox box create waits on the Bridge's readiness read, so a box with Bridge 0.4.11 is not failed for an `unknown` runner. A Bridge that refuses a session before its first turn keeps its subscription error and sign-in guidance (2.0.41). A reader that reconnects to an exact run keeps the generated message and part IDs (2.0.42).
- **agent-interface 5.10.53,** the version agent-provider-cli-bridge 2.0.43 requires, so Braid compiles in one copy. Its changes are additive: an optional `outputText` profile field and an optional model send budget on subscription environments.

## Known issues

- 110 of the 120 packages `npm install --global @tangle-network/braid` installed in 0.3.33 come with the CLI Bridge; without them the install takes 2.6-4.8 s (board #11641).
- A start with a saved configuration still waits for the Bridge before its first frame (board #11648).
- A run whose runner stops answering stays reconnecting until you cancel it (board #11698).
