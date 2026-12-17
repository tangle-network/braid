# Agent queue

Run `braid` for the operator home when local sources report agents or remote sources are configured. An installed CLI with an empty list still leads to conversation setup. `braid agents` opens the queue explicitly. An empty first-run machine follows the existing setup flow. Explicit conversation and runner invocations open their original surfaces.

| Source | How Braid finds it | Available controls |
| --- | --- | --- |
| Fleet | `fleet attention --json` | Open the advertised terminal, answer with a delivery receipt, confirm a stop |
| Native sessions | `harness-sessions live --json` | Open when the projection supplies a supported terminal target |
| Discovery workers | Comma-separated local run ids in `BRAID_DISCOVERY_RUNS` | Answer or cancel a live worker through the run's owner-scoped Runtime control handle |
| Braid conversations | The current workspace's configured journal | Open that exact conversation |

A Fleet lane and native session with the same reported place and native session ID appear as one lane when exactly one row from each source matches on that connection. The lane keeps its waiting state, answer and stop controls. Its details show the native session and state. Enter opens the native terminal when the session supplies a supported target, or the lane when Fleet supplies the open action. In `braid agents --json`, `nativeSession` carries the session's source row ID, state, summary, evidence and open source. Children of a merged session link to the lane. Incomplete or ambiguous identities stay separate.

Set `BRAID_AGENT_HOSTS` to a comma-separated list of SSH aliases for operator machines or existing sandboxes. Braid runs its own installed copy of the native reader locally, including when no global reader is installed. Each SSH host supplies its own `fleet attention --json` and `harness-sessions live --json`. Install or update the remote native reader on that host with `npm i -g @tangle-network/harness-sessions`. Remote actions go back through the SSH connection that supplied the row. Every alias must be usable with batch-mode authentication.

The default queue splits owner waits into two sections. **Asks you** contains agents in `needs-you` state waiting for the owner. **Your turn** contains agents in `idle` state whose turn ended and whose source says they await the owner. Each section runs oldest first, with undated rows last. The header counts both sections separately. Press `t` in the owner view to select the oldest row in **Your turn**. Each supervisor has a count of the agents waiting on it. Enter on a supervisor group lists its waiting agents. Press `v` for all agents and again for owner waits. Search spans all agents. Items whose source cannot identify a recipient remain available in the full view. Fleet determines whether a later message resolved an older ask from its own records.

The queue refreshes sources independently every ten seconds. Failed sources appear by name. Press `!` to read each reason and repair command. Selection follows the agent id as other rows move. Use the arrow keys to select, `/` to find an agent and Enter to open its advertised terminal. Exit the viewer or detach the tmux client to return. Press `a` to compose the action shown, `x` then `y` to cancel, or `n` to open a Braid conversation. The row, keyboard shortcut and composer name the delivery effect. **Answer question** reaches the pending question. **Send follow-up** queues text until the running turn finishes. **Steer** delivers text into the current turn. Older sources that omit the effect show **Send message**, with delivery timing marked unknown in the composer. Enter submits the message. Only source-supported actions appear in the footer. If Fleet accepts an answer before the recipient reads it, the queue follows the same message id for two minutes and updates the receipt when Fleet confirms delivery.

The Fleet and native CLI readers accept up to 2,048 items and 8 MiB per source response. When either bound is exceeded, the queue marks that source unavailable and keeps the other sources visible.

`braid agents --json` takes one snapshot. It returns all sorted rows, their reported `waitsOn` recipients, the names of unavailable sources, and `sourceIssues` with each failure's name, reason and suggested command when available. A partial snapshot exits with status 1. Raw process output, capability handles and conversation transcripts stay outside this projection.

Queue messages go to the selected producer as ordinary text. Drafts are masked while editing. Braid refuses text changed by its credential or terminal sanitizer before dispatch. Use a credential reference or the original protected interaction for secret values.
