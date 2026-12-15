# Braid 0.3.30 release notes

This release carries everything in the [0.3.29 notes](release-notes-0.3.29.md):
- setup runs Tangle Sandbox and Tangle Inference on profiles that answer and bill the account;
- the preselected agent is checked while you read the review;
- a spent free quota leads to the paid route.

Braid now installs CLI Bridge 0.4.8. The 0.3.29 release run was still waiting for a gate slot when this release was cut.

## First answer

- **The setup screen's model list arrives in milliseconds** (CLI Bridge #530, #531). The Bridge starts OpenCode's catalog reads while its own server loads and reads them in one round. On a host with 8 or more cores, the first listing answers 22 to 24 ms after the Bridge's health check, against 6.0 to 6.5 s before (Tangle Sandbox gates). On 4 cores it is 2.1 to 3.3 s.

- **Every task reaches the runner about 0.9 s sooner.** Braid starts its Bridge with a 30 s cache for each runner's readiness check, which otherwise ran `opencode --version` and an executor check before every session and capability request. In a Tangle Sandbox gate, the first task of a fresh Bridge went from 3.0 to 1.9 s to its first answer, and later tasks from 1.5 to 0.45 s (with the Bridge's session claim, cli-bridge #541, in the next Bridge release). A runner that signs out inside those 30 s fails inside its turn instead of before it.

- **First-run setup asks the Bridge for each runner's sign-in state** (#422). It used to start a second Bridge process to read it. A first-run start now runs 5 OpenCode processes instead of 8 and 16 to 18 CPU-seconds instead of 27 to 29. In a Tangle Sandbox gate, braid to the setup screen went from 7.1-7.9 s to 4.2-7.0 s. An older Bridge that does not serve the route still gets the old read.

## Long sessions

- **A runner that keeps working after its reply no longer strands the conversation** (CLI Bridge #535).
  - When Claude Code ran a background task, it could start a turn on its own after Braid's turn ended. Then the next message was refused, and the run ended in "provider recovery failed".
  - The Bridge now keeps the turn open while that turn's background tasks run, for up to 30 minutes. It refuses permission requests that arrive outside any turn instead of leaving them waiting.
- **A refused message ends with its reason, never a resend** (#423).
  - If the runner's session still moved on outside Braid, the run ends failed with a plain reason: which runner kept working, that nothing ran, and that `/new` starts a fresh conversation.
  - Braid no longer sends the refused message again, and the run is no longer left unknown.

## Releases

- **The release's own checks run ahead of development work on the gate hosts** (#424). The 0.3.29 release's account check waited hours behind development gates on a loaded host; release checks now run as the release checks the gate admits first.

## Known issues

- On hosts with fewer than 8 logical cores, the Bridge does not start the catalog reads early, and the setup screen waits for them as before.
- A release's first-turn check can stall when OpenCode's free model does not answer (board #11489).
