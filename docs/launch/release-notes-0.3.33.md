# Braid 0.3.33 release notes

This release carries everything in the [0.3.32 notes](release-notes-0.3.32.md).

Braid now installs CLI Bridge 0.4.10 (the `braid-0.4.10` asset, cli-bridge 6bd9c47e) and still installs agent-runtime 15.0.16.

## Bridge start

- **The Bridge Braid starts loads compiled JavaScript** (CLI Bridge #573).
  - Each Bridge start used to compile about 200 TypeScript files through tsx and esbuild. The Bridge's session store also installed better-sqlite3's native addon.
  - The Bridge now starts from its compiled `dist/` tree and keeps its sessions in Node's built-in `node:sqlite`.
  - A cold Bridge start, from spawn to its first `/health` answer, went from 3.41 to 1.58 s at the median and from 4.34 to 2.63 s at p95 (10 fresh Tangle Sandboxes each, Braid's launch environment). On the same boxes the 0.4.9 package's median was 2.88 s.
  - The installed Bridge went from 66.8 to 29.0 MB: it no longer installs tsx, esbuild or better-sqlite3.
  - Installed globally with npm in one fresh Tangle Sandbox, Braid's tree went from 272.0 to 240.2 MB and from 175 to 171 packages (0.3.31 against this release's candidate, one install each).
- **Also from CLI Bridge 0.4.10:**
  - A long reasoning part no longer stalls the Bridge's status reads and stream (#555).
  - A retained OpenCode turn whose provider asks for a long retry wait fails `upstream_unavailable` with the provider's message and reset time, where it used to hang (#564).
  - OpenCode graph turns honor JSON response mode (#570).
  - A retained native turn keeps host-authorized tool access without a coordination bearer (#571).
  - OpenCode plugin setup finishes before a home is released (#572).

## Known issues

- A first start's setup screen still waits for the Bridge's model and runner lists. `/v1/seats` probes runners Braid doesn't use (board #11641). The faster Bridge start shortens this wait; it has not been measured on this release.
- A start with a saved configuration still waits for the Bridge before its first frame (board #11648).
- `npm install --global @tangle-network/braid` takes 10-23 s in a fresh Tangle Sandbox, mostly npm resolving package metadata (board #11639). The smaller tree did not shorten it measurably: in this release's gate, one cold-cache install took 8.6 s for the candidate and 8.4 s for 0.3.31.
- A release's first-turn check can stall when OpenCode's free model doesn't answer (board #11489).
