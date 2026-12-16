# Braid 0.3.32 release notes

This release carries everything in the [0.3.31 notes](release-notes-0.3.31.md).

Braid still installs CLI Bridge 0.4.9 and agent-runtime 15.0.16.

## First start

- **A first start draws its frame before Braid loads or asks the Bridge anything** (#444).
  - Braid used to wait for its application modules to load (3.6 s cold in a Tangle Sandbox), then for the Bridge's `/health`, `/v1/models` and `/v1/seats`. Only then did it draw anything. A first start in a fresh Sandbox stayed blank for 3.6-7.9 s, 6.4 s at the median (Braid 0.3.31, 10 starts).
  - It now draws "Checking for agents on this machine…" right away. In a packed build that skipped the startup bundle, that frame took 0.51-0.91 s; this release's own number comes from the published package.
  - That frame ignores every key except Ctrl+C, so an Enter typed early can't confirm setup.
  - The setup screen you act on still waits for the Bridge, about 5-9 s on a fresh Sandbox (board #11641).
- **A Bridge endpoint on a port that fetch refuses no longer hangs Braid for 30 s** (#443).
  - Braid used to start a Bridge on such a port, port 9 for example, and then ask its health until the start deadline passed, because fetch refuses those ports (["bad port"](https://fetch.spec.whatwg.org/#port-blocking)).
  - It now never starts a Bridge it could not reach.

## Packaging

- **A package packed by hand carries the startup bundles.** `pnpm pack` now builds them first (`prepack`), so a package packed after `tsc` alone no longer leaves them out. A test packs a copy of the repository to check it.

## Releases

- **A merge during a release no longer stops its publish** (#440).
  - The release driver used to lock main for about 50 minutes per release.
  - Main now stays open until the publish. When only tests, docs or scripts merged meanwhile, the release publishes main's head on the earlier commit's live evidence. The workflow accepts that only when the package is byte-identical.
- **Every script test runs** (#442). The suite used to run a hand-kept list of script tests, and the release driver's own tests were missing from it.

## Known issues

- A first start's setup screen waits about 5-9 s in a fresh Tangle Sandbox for the Bridge's model and runner lists. `/v1/seats` probes runners Braid doesn't use (board #11641).
- A start with a saved configuration still waits for the Bridge before its first frame (board #11648).
- `npm install --global @tangle-network/braid` takes 10-23 s in a fresh Tangle Sandbox, mostly npm resolving about 270 packages' metadata (board #11639).
- A release's first-turn check can stall when OpenCode's free model doesn't answer (board #11489).
