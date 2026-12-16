# First run: the first frame before the Bridge answers

Two recordings of a stranger's first `braid`, at 120x40, each with a fresh HOME, an empty project and its own cold CLI Bridge port.
`first-start-before.cast` runs the published 0.3.31 from npm; `first-start-after.cast` runs this change (245f675a) packed the way the release packs it (`scripts/clean.mjs`, `tsc -p tsconfig.build.json`, `pnpm pack`) and installed globally.

| Recording | First frame | Setup screen |
|---|---|---|
| `first-start-before.cast` | 5.22 s, the composer preview, 0.15 s before setup | 5.38 s |
| `first-start-after.cast` | 0.46 s, "Checking for agents on this machine…" | 5.90 s |

Both were recorded on 2026-12-16 in one Tangle Sandbox gate run (`sandbox-1e55c561673718bb223909f3fd8e2efc`, host `76db1e59ba1d`, Node 22.24.0), the after start right after the before start, with the first start's Bridge and runners stopped in between.
Nothing in them is simulated.

The setup screen's time is the Bridge's: in the same run's eight interleaved starts (before, after, after, before, twice) and two more such runs (`sandbox-b2a2756d144c727a106eb3cdbbb707e2`, `sandbox-3e8325880050964db30d3970c67d5430`), setup drew at a median of 5.15 s before and 5.17 s after (n=12 each), while the first frame moved from a median of 5.00 s to 0.45 s.

Play one with `asciinema play artifacts/verification/first-run-first-frame/first-start-after.cast`.
