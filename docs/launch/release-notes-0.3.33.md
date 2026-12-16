# Braid 0.3.33 release notes

This release carries everything in the [0.3.32 notes](release-notes-0.3.32.md).

Braid still ships CLI Bridge 0.4.9 and agent-runtime 15.0.16. agent-runtime is now compiled into Braid instead of installed beside it.

## Install

- **`npm install --global @tangle-network/braid` takes 5.3-8.2 s in a fresh Tangle Sandbox, down from 10.4-23.4 s** (#447, board #11639).
  - Most of the install was npm resolving metadata for about 270 packages. Braid now compiles its own JavaScript and its pure-JavaScript dependencies into its package, so npm installs 120 packages instead of 176 (129 MB instead of 272 MB).
  - npm still installs the native bindings (`koffi`, `@napi-rs/keyring`, `better-sqlite3-multiple-ciphers`), the CLI Bridge, `@earendil-works/pi-codemode` and `undici`, which load files by path.
  - Over 10 fresh Sandboxes the install took 6.8 s at the median and 8.2 s at the 95th percentile (0.3.31: 15.5 s and 23.4 s). The first frame followed in 0.26-0.38 s.
- **uv installs on your first analysis instead of with Braid.** It is a 55 MB binary that only trace analysis starts. Your first analysis installs the pinned `@dataiku/uv` with your npm into `~/.cache/braid/uv-0.12.0`; if npm cannot reach the registry, analysis says it is unavailable and shows npm's error.

## Packaging

- **A package packed by hand carries the bundle.** `pnpm pack` now builds it first (`prepack`), so a package packed after `tsc` alone, which emits only declarations, no longer ships without its JavaScript. A test packs a copy of the repository to check it.

## Known issues

- 110 of the 120 packages `npm install --global @tangle-network/braid` installs come with the CLI Bridge; without them the install takes 2.6-4.8 s (board #11641).
- A start with a saved configuration still waits for the Bridge before its first frame (board #11648).
- A run whose runner stops answering stays reconnecting until you cancel it (board #11698).
