# Braid 0.3.35 release notes

Run `braid agents` to see local Claude Code and Codex sessions as soon as you install Braid. When Fleet and the session reader report the same agent on the same host, its lane appears once. You can answer from that row or press Enter to open the session's terminal when available.

## Find a missing source

Press `!` in the queue to see which host and program need attention. If a remote host has no session reader, or its reader predates the `live` command, run `npm i -g @tangle-network/harness-sessions` on that host. Braid includes the reader for your own machine. Set `BRAID_AGENT_HOSTS` to your SSH aliases to include other hosts.

Scripts can read the host, reason and suggested command in `braid agents --json` under `sourceIssues`. If one source sends more than 2,048 rows, the queue marks it unavailable and keeps showing the other sources.

## Answer from the queue

Braid masks your draft while you type. It refuses to send text that its credential or terminal filters would change. Use a credential reference or the agent's protected prompt for a secret.

If an agent’s question changes while you type, Braid asks you to select the new question before sending your answer.

Runtime workers with long identifiers now stay visible in the queue. Braid keeps a stable ID for the row and its parent when the original ID cannot be displayed safely.

## Install or update

```sh
npm install --global @tangle-network/braid@0.3.35
braid agents
```

## Verification

On shared build hosts, checks wait for the requested screen or event to appear. Dedicated performance runs still measure how long frames and key responses take.

Integration tests cover cancelling a Runtime worker from the queue. Live cancellation remains unverified under board items #11831 and #11832.
