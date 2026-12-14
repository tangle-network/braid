# Braid 0.3.24 release notes

On a CLI Bridge connection, a Claude Code run now shows what it would cost as an estimate, and a model change in the middle of a live session is refused up front with what to do instead. A conversation carried onto the Bridge from another runner keeps running. A tool call whose arguments are named like secrets no longer stops the journal. Braid installs CLI Bridge 0.4.4.

## CLI Bridge connections

- **A Bridge run shows the runner's estimate.** Claude Code names a price worked out from token rates. On a subscription seat nobody is billed that amount, so Braid shows it as an estimate: `~$0.42 est.` on the status line (with `not billed on a seat` when the row has room), `~$0.4231 est.` in the run summary, and in rpc `runs[].costStatus: "estimated"` with `estimatedCostUsd`, `costLabel` and `costNote`; `costUsd` stays unset. Codex on the Bridge reports tokens and no price, so it still shows no cost (#407).
- **A model change on a live session is refused before anything is sent, in plain words.** A conversation that the Bridge runs as one live runner session (Claude Code and Codex) cannot change its model yet. In 0.3.23 the turn answered `CONTEXT_TRANSFER_UNKNOWN` ("The selected destination provider does not support retry-safe portable context transfer"). With CLI Bridge 0.4.4, which can import the conversation, it would instead fail on the new session's turns. Braid now refuses it before it transfers anything and says what works: start a new conversation on the other model (`/new`), or set the model back (`/model <previous>`). The composer shows the same reason, and `braid rpc` answers `CONTEXT_TRANSFER_UNAVAILABLE` with it (#409).
- **A conversation carried in from another runner keeps running.** Switching a conversation's runner on one Bridge, for example from OpenCode to Claude Code, carries it into a new session there. That session runs one process per turn, without permission or question prompts and without steer, and its later turns stay that way. Braid reads what the new session can do from the session itself, so it asks for no prompt the session would refuse and never moves it onto the live session API, which refuses an imported session. In 0.3.23 such a switch onto Claude Code 2.1.346 or Codex 0.177.4 was refused, because CLI Bridge 0.4.3 did not report that it could import them (#410).

## Journal

- **A tool call whose arguments are named like secrets is journaled.** A runner's shell tool can take `max_output_tokens`, and the journal refused any event holding a field named like a secret, whatever its value, so one such tool call stopped the run's journal (`SECRET_PAYLOAD_REJECTED`; in a packed Braid the process ended). Braid now withholds such fields from the tool call it journals and counts them; the journal still refuses a secret-named field anywhere else (#406).

## Verification

- **Capability matrix.** A runner's own notice no longer hangs a terminal cell, a Sandbox left running outranks a failure that is not a verdict, the slash-commands cell waits for Braid's command list, a subagent started in the background reads `SUBAGENT_REPLY_NOT_DELIVERED` when its reply never arrives, and the switch cell records what the Bridge reports for context transfer (#402).

The carried conversation (#410) is proven against a CLI Bridge test server through Braid's production composition, not live. Codex on a subscription sign-in was not run live for this release. The leftover-Sandbox fix (#405) shipped in 0.3.23.

## Known issues

- **A model change on a live Bridge session is refused.** See above: start a new conversation on the other model, or set the model back. A Bridge that adopts an imported session into its live session API will lift this.
- **A subagent that Claude Code starts in the background can lose its reply.** When Claude Code starts a subagent in the background and ends its turn, the child task shows as completed and the subagent's reply does not reach the conversation. A subagent the runner waits for arrives with its reply. This happened in two of four live runs on a local CLI Bridge.

## CLI Bridge 0.4.4

Braid installs CLI Bridge 0.4.4 (was 0.4.3) and `@tangle-network/agent-provider-cli-bridge` 2.0.39 (was 2.0.37 in 0.3.23).

- **History import for the installed runners.** The Bridge carries a conversation into a fresh Claude Code 2.1.346 or Codex 0.177.4 session. Before, both versions were missing from the Bridge's list of runners proven for import, so it reported no context transfer for them.
- **An idle runner holds no executor slot** on a Bridge that serves one user.
- **The provider runs an imported session one process per turn**, the only route on which the Bridge admits it.
