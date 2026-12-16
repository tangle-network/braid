# Braid 0.3.33 release notes

This release carries everything in the [0.3.32 notes](release-notes-0.3.32.md).

Braid now installs CLI Bridge 0.4.11 (the `braid-0.4.11` asset, cli-bridge c47365d1: main a9f7b3c1 plus its version) and compiles in agent-provider-cli-bridge 2.0.43, agent-interface 5.10.53 and agent-runtime 15.0.16; agent-runtime is no longer installed beside it.

## Install

- **`npm install --global @tangle-network/braid` takes 5.3-8.2 s in a fresh Tangle Sandbox, down from 10.4-23.4 s** (#447, board #11639).
  - Most of the install was npm resolving metadata for about 270 packages. Braid now compiles its own JavaScript and its pure-JavaScript dependencies into its package, so npm installs 120 packages instead of 176 (129 MB instead of 272 MB).
  - npm still installs the native bindings (`koffi`, `@napi-rs/keyring`, `better-sqlite3-multiple-ciphers`), the CLI Bridge, `@earendil-works/pi-codemode` and `undici`, which load files by path.
  - Over 10 fresh Sandboxes the install took 6.8 s at the median and 8.2 s at the 95th percentile (0.3.31: 15.5 s and 23.4 s). The first frame followed in 0.26-0.38 s.
- **uv installs on your first analysis instead of with Braid.** It is a 55 MB binary that only trace analysis starts. Your first analysis installs the pinned `@dataiku/uv` with your npm into `~/.cache/braid/uv-0.12.0`; if npm cannot reach the registry, analysis says it is unavailable and shows npm's error.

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

## Long runs

- **A run whose runner stops answering ends instead of reconnecting forever** (#450, board #11698).
  - After 5 minutes with no event from the provider, the run ends `failed`: "the runner stopped answering for 5 minutes; its provider last reported the run as streaming". The conversation takes your next message at once, and the provider's session is kept, so the next message continues it where the route allows.
  - A run waiting on your answer to a question or permission is never ended for silence.
- **A long tool call is not mistaken for a stalled runner** (#453, board #11725). Nothing reaches Braid while a tool such as a build or test suite runs, so a run whose last event started a tool call gets 60 minutes of silence instead of 5, and its cause names the tool.

## Runtime packages

- **agent-provider-cli-bridge 2.0.43.** A Sandbox box create waits on the Bridge's readiness read, so a box with Bridge 0.4.11 is not failed for an `unknown` runner. A Bridge that refuses a session before its first turn keeps its subscription error and sign-in guidance (2.0.41). A reader that reconnects to an exact run keeps the generated message and part IDs (2.0.42).
- **agent-interface 5.10.53,** the version agent-provider-cli-bridge 2.0.43 requires, so Braid compiles in one copy. Its changes are additive: an optional `outputText` profile field and an optional model send budget on subscription environments.

## Packaging

- **A package packed by hand carries the bundle.** `pnpm pack` now builds it first (`prepack`), so a package packed after `tsc` alone, which emits only declarations, no longer ships without its JavaScript. A test packs a copy of the repository to check it.

## Known issues

- 110 of the 120 packages `npm install --global @tangle-network/braid` installs come with the CLI Bridge; without them the install takes 2.6-4.8 s (board #11641).
- A start with a saved configuration still waits for the Bridge before its first frame (board #11648).
- The setup screen takes keys only after the Bridge answers, about 5-9 s on a fresh Tangle Sandbox (board #11706).
- A keyless OpenCode user whose free quota is spent sees the run end after 5 minutes rather than OpenCode's refusal: OpenCode 1.19.6 retries the refusal until the UTC day ends (board #11712).
