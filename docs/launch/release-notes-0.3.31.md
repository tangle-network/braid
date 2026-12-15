# Braid 0.3.31 release notes

This release carries everything in the [0.3.30 notes](release-notes-0.3.30.md).

Braid now installs CLI Bridge 0.4.9 and agent-runtime 15.0.16.

## Long sessions

- **The next message after a refused continuation runs** (#432, CLI Bridge #562).
  - Claude Code can run a turn on its own outside Braid, and the Bridge can lose a session in a restart. Either way, the refused message used to say "Start a new conversation with /new", and the branch's next message was refused too.
  - The refused run now shows one line saying what happened and what sending again does. Braid records the refusal as a durable event and never resends the refused operation.
  - The next message continues that session from the boundary the Bridge observed. Braid does this only when the Bridge advertises `capabilities.nativeContinuation = 'cli-bridge.native-continuation.observed-boundary.v1'`. Bridge 0.4.9 is the first that does.
  - Without that capability, or when the session is gone, the next message starts a fresh native session on the same branch. The line says that session starts without the earlier turns.
- **Fewer long paid turns are lost to the connection** (#428, #430).
  - A turn that reconnects with a long whole-text backlog completes, and `get_state` keeps answering within 2 s. The run no longer ends in a backpressure error.
  - A status read that misses its deadline is asked again before the run counts as lost.
  - In the 2026-12-15 Terminal-Bench camera run (Braid 0.3.28, OpenCode on Tangle Router `fireworks/glm-5p3-flash`), 13 of 21 finished turns failed for causes that were not the task's. The reconnect and status fixes cover 7 of the 13. The larger output cap below targets 5 more, which no rerun has measured yet. The slow result read (1) is still open (see Known issues).
- **The bundled `coding-agent` profile asks for 131,072 output tokens per call**, the Router's ceiling for GLM-5.3 routes (#428). OpenCode's 32,000-token default had stopped every long call at about 36,000 hidden reasoning tokens.
  - The Bridge now applies the profile's cap to each model call. A capped turn ends with an `output_cap` error carrying the runner's message (CLI Bridge #550).
  - Braid ends such a run `failed` instead of `unknown`, but does not yet show the cause (see Known issues).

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

- On the Bridge's native retained path, a run whose result read takes longer than the stream idle bound still ends `unknown`. In a test with a 50 s read it ended after 135 s with "the provider status read timed out" (#430's skipped case).
- A run the Bridge ends at the output cap shows "no cause was recorded" instead of the `output_cap` message (#430's skipped case).
- A release's first-turn check can stall when OpenCode's free model does not answer (board #11489).
- Placement can put most of a burst of Sandbox boxes on one host (board #11555). A large parallel run can then stop at `CAPACITY_EXHAUSTED` before the region is full.
