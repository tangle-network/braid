# Braid 0.3.31 release notes

This release carries everything in the [0.3.30 notes](release-notes-0.3.30.md).

Braid now installs CLI Bridge 0.4.9 and agent-runtime 15.0.16.

## Long sessions

- **The next message after a refused continuation runs** (#432, CLI Bridge #562).
  - Claude Code can run a turn on its own outside Braid, and the Bridge can lose a session in a restart. Either way, the refused message used to say "Start a new conversation with /new", and the branch's next message was refused too.
  - The refused run now shows one line saying what happened and what sending again does. Braid records the refusal as a durable event and never resends the refused operation.
  - The next message continues that session from the boundary the Bridge observed. Braid does this only when the Bridge advertises `capabilities.nativeContinuation = 'cli-bridge.native-continuation.observed-boundary.v1'`. Bridge 0.4.9 is the first that does.
  - Without that capability, or when the session is gone, the next message starts a fresh native session on the same branch. The line says that session starts without the earlier turns.
- **Long paid turns finish instead of ending `unknown` or `rpc_failed`** (#428).
  - A reconnecting stream replays its backlog through the same coalescing as the live stream, so `get_state` still answers and no backpressure error ends the run.
  - Braid reads an ended run's result under a 75 s bound instead of the 45 s stream idle bound.
  - The stall probe asks for status only.
  - A status read that misses its deadline is asked again before the run counts as lost.
  - In the 2026-12-15 Terminal-Bench camera run (Braid 0.3.28, OpenCode on Tangle Router `fireworks/glm-5p3-flash`), 13 of 21 finished turns failed for causes that were not the task's. 8 of those 13 had these causes.
- **The bundled `coding-agent` profile asks for 131,072 output tokens per call**, the Router's ceiling for GLM-5.3 routes (#428). OpenCode's 32,000-token default had stopped every long call at about 36,000 hidden reasoning tokens.
  - The Bridge now applies the profile's cap to each model call (CLI Bridge #550).
  - A turn that still hits the cap fails with type `output_cap` and the runner's message instead of ending `unknown` with 0 tokens.

## First answer

- **OpenCode turns start on a server started before them** (CLI Bridge #539, #541, #543, #560).
  - A new session or a stateless turn claims an OpenCode server that has already loaded what its first prompt loads.
  - Independent endpoints warm together.

## Reliability in the Bridge

- Kept across turns:
  - failed and interrupted shell commands, with their exit codes (CLI Bridge #544);
  - native snapshots and process exits (#545);
  - Codex and Claude journals, at each native handoff (#551);
  - the native transcript, when SQLite commits during capture (#557).
- Saved conversations stream one SQLite page at a time (#565).
- A refused retained session names the oversized profile field (#552).

## Releases

- **Live evidence waits while someone else's boxes are on the release-proof account** (#429). 0.3.30's Live Evidence failed twice because another lane's Sandbox boxes started and stopped on that account during the run.
  - The release driver now settles only when no other holder started a box in the last hour.
  - It names the holder's key ids in its log.

## Known issues

- A release's first-turn check can stall when OpenCode's free model does not answer (board #11489).
- Placement can put most of a burst of Sandbox boxes on one host (board #11555). A large parallel run can then stop at `CAPACITY_EXHAUSTED` before the region is full.
