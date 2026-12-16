# Braid 0.3.32 release notes

This release carries everything in the [0.3.31 notes](release-notes-0.3.31.md).

Braid still ships CLI Bridge 0.4.9 and agent-runtime 15.0.16. agent-runtime is now compiled into Braid instead of installed beside it.

## First start

- **A first start draws its frame before Braid loads or asks the Bridge anything** (#444).
  - Braid used to wait for its application modules to load (3.6 s cold in a Tangle Sandbox), then for the Bridge's `/health`, `/v1/models` and `/v1/seats`. Only then did it draw anything. A first start in a fresh Sandbox stayed blank for 3.6-7.9 s, 6.4 s at the median (Braid 0.3.31, 10 starts).
  - It now draws "Checking for agents on this machine…" right away. In a packed build that skipped the startup bundle, that frame took 0.51-0.91 s; this release's own number comes from the published package.
  - That frame ignores every key except Ctrl+C, so an Enter typed early can't confirm setup.
  - The setup screen you act on still waits for the Bridge, about 5-9 s on a fresh Sandbox (board #11641).
- **A Bridge endpoint on a port that fetch refuses no longer hangs Braid for 30 s** (#443).
  - Braid used to start a Bridge on such a port, port 9 for example, and then ask its health until the start deadline passed, because fetch refuses those ports (["bad port"](https://fetch.spec.whatwg.org/#port-blocking)).
  - It now never starts a Bridge it could not reach.

## Install

- **`npm install --global @tangle-network/braid` takes 5.3-8.2 s in a fresh Tangle Sandbox, down from 10.4-23.4 s** (#447, board #11639).
  - Most of the install was npm resolving metadata for about 270 packages. Braid now compiles its own JavaScript and its pure-JavaScript dependencies into its package, so npm installs 120 packages instead of 176 (129 MB instead of 272 MB).
  - npm still installs the native bindings (`koffi`, `@napi-rs/keyring`, `better-sqlite3-multiple-ciphers`), the CLI Bridge, `@earendil-works/pi-codemode` and `undici`, which load files by path.
  - Over 10 fresh Sandboxes the install took 6.8 s at the median and 8.2 s at the 95th percentile (0.3.31: 15.5 s and 23.4 s). The first frame followed in 0.26-0.38 s.
- **uv installs on your first analysis instead of with Braid.** It is a 55 MB binary that only trace analysis starts. Your first analysis installs the pinned `@dataiku/uv` with your npm into `~/.cache/braid/uv-0.12.0`; if npm cannot reach the registry, analysis says it is unavailable and shows npm's error.

## Packaging

- **A package packed by hand carries the bundle.** `pnpm pack` now builds it first (`prepack`), so a package packed after `tsc` alone, which emits only declarations, no longer ships without its JavaScript. A test packs a copy of the repository to check it.

## Releases

- **A merge during a release no longer stops its publish** (#440).
  - The release driver used to lock main for about 50 minutes per release.
  - Main now stays open until the publish. When only tests, docs or scripts merged meanwhile, the release publishes main's head on the earlier commit's live evidence. The workflow accepts that only when the package is byte-identical.
- **Every script test runs** (#442). The suite used to run a hand-kept list of script tests, and the release driver's own tests were missing from it.

## Known issues

- A first start's setup screen waits about 5-9 s in a fresh Tangle Sandbox for the Bridge's model and runner lists. `/v1/seats` probes runners Braid doesn't use (board #11641).
- A start with a saved configuration still waits for the Bridge before its first frame (board #11648).
- 110 of the 120 packages `npm install --global @tangle-network/braid` installs come with the CLI Bridge; without them the install takes 2.6-4.8 s (board #11641).
- A release's first-turn check can stall when OpenCode's free model doesn't answer (board #11489).
