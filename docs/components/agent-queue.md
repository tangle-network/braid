# Agent queue

Run `braid` for the operator home when `fleet` or `harness-sessions` is on PATH or remote sources are configured. `braid agents` opens the queue explicitly. An empty first-run machine follows the existing setup flow. Explicit conversation and runner invocations open their original surfaces.

| Source | How Braid finds it | Available controls |
| --- | --- | --- |
| Fleet | `fleet attention --json` | Open the advertised terminal, answer with a delivery receipt, confirm a stop |
| Native sessions | `harness-sessions live --json` | Open when the projection supplies a supported terminal target |
| Discovery workers | Comma-separated local run ids in `BRAID_DISCOVERY_RUNS` | Answer or cancel a live worker through the run's owner-scoped Runtime control handle |
| Braid conversations | The current workspace's configured journal | Open that exact conversation |

Set `BRAID_AGENT_HOSTS` to a comma-separated list of SSH aliases for operator machines or existing sandboxes. Braid runs the same two projection commands on each host. Remote actions go back through the SSH connection that supplied the row. Every alias must be usable with batch-mode authentication.

The queue refreshes sources independently every ten seconds. Failed sources appear by name. Selection follows the agent id as other rows move. Use the arrow keys to select, `/` to find an agent and Enter to open its advertised terminal. Exit the viewer or detach the tmux client to return. Press `a` to answer, `x` then `y` to cancel, or `n` to open a Braid conversation. Only source-supported actions appear in the footer.

`braid agents --json` takes one snapshot. It returns the sorted rows and the names of unavailable sources. A partial snapshot exits with status 1. Source diagnostics, capability handles and conversation transcripts stay outside this projection.
