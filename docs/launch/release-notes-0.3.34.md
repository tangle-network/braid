# Braid 0.3.34 release notes

Run `braid agents` to see which agents on your Mac, remote hosts and Tangle Sandboxes are waiting for you. The queue puts your oldest waits first. Open an agent's terminal, answer a question or confirm a cancellation when the agent offers that action, then return to the same row.

## Find the agent that needs you

- Braid reads Claude Code and Codex sessions through `harness-sessions` and lanes through `fleet`. Set `BRAID_AGENT_HOSTS` to a comma-separated list of SSH aliases to include remote hosts, and `BRAID_DISCOVERY_RUNS` to the Discovery run IDs whose workers you want to follow. Conversations in the current Braid workspace appear alongside those agents.
- Start `braid` to open the queue when it finds agents to supervise. Press `v` for all agents, including those waiting on another supervisor. Press `n` to work in a Braid conversation.
- The row shows whether a message answers a pending question, steers a running turn or queues a follow-up. After you send it, the queue shows the source's acknowledgement. If one source becomes unavailable, Braid names it and keeps refreshing the others.

## Install or update

```sh
npm install --global @tangle-network/braid@0.3.34
braid agents
```

## Verification limit

Integration tests exercise Runtime worker cancellation from the queue and check the resulting worker tree. Live cancellation of a Runtime worker remains unverified because the live proof is blocked by board items #11831 and #11832.
