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

The default queue splits owner waits into two sections. **Asks you** contains agents in `needs-you` state waiting for the owner. **Your turn** contains agents in `idle` state whose turn ended and whose source says they await the owner. Each section runs oldest first, with undated rows last. A native session waiting on you adds the time you last wrote to it (`lastHumanAt`) beside its question as `ownerRepliedAt`. Fleet lane rows carry no such time, even when joined to a native session, because a lead's `fleet send` or steer reads as human input in the session file. When you wrote after the wait began, the row reads **you replied** with its age and the details say `You wrote 2h ago, after this began`, so an ask you already answered is visible as answered; otherwise the details say `You last wrote 5h ago`. Braid does not move such a row out of **Asks you**: the source decides what waits, and a reply time that does not parse is dropped. The header counts both sections separately. Press `t` in the owner view to select the oldest row in **Your turn**. Each supervisor has a count of the agents waiting on it. Enter on a supervisor group lists its waiting agents. Press `v` for all agents and again for owner waits. Search spans all agents. Items whose source cannot identify a recipient remain available in the full view. Fleet determines whether a later message resolved an older ask from its own records.

The queue refreshes sources independently every ten seconds. Failed sources appear by name. Press `!` to read each reason and repair command. Selection follows the agent id as other rows move. Use the arrow keys to select, `/` to find an agent and Enter to open its advertised terminal. Exit the viewer or detach the tmux client to return. Press `a` to compose the action shown, `x` then `y` to cancel, or `n` to open a Braid conversation. The row, keyboard shortcut and composer name the delivery effect. **Answer question** reaches the pending question. **Send follow-up** queues text until the running turn finishes. **Steer** delivers text into the current turn. Older sources that omit the effect show **Send message**, with delivery timing marked unknown in the composer. Enter submits the message. Only source-supported actions appear in the footer. If Fleet accepts an answer before the recipient reads it, the queue follows the same message id for two minutes and updates the receipt when Fleet confirms delivery.

The Fleet and native CLI readers accept up to 2,048 items and 8 MiB per source response. When either bound is exceeded, the queue marks that source unavailable and keeps the other sources visible.

`braid agents --json` takes one snapshot. It returns all sorted rows, their reported `waitsOn` recipients and `ownerRepliedAt` times, the names of unavailable sources, and `sourceIssues` with each failure's name, reason and suggested command when available. A partial snapshot exits with status 1. Raw process output, capability handles and conversation transcripts stay outside this projection.

## One effect for each action

Braid gives every answer and stop an ID and saves it before sending, one owner-only file for each under `~/.local/state/braid/agent-operations`. The file names the source, the row, its title, the kind and the time. It never holds the message. It does hold a SHA-256 digest of the kind, row, revision and text, so Braid can tell a repeat from another request. The digest is not secret protection: someone who can read the file can check a guess at a short answer against it. When the source confirms the outcome, Braid deletes the file.

If the console closes or loses the source's answer, delivery is unknown and nothing is sent again on its own. The next console asks the source what became of each saved ID and shows every reply until your next action; it deletes a file only after showing its outcome, except that a file older than seven days is deleted without a report. Acting on that row again checks first:

- The source already has the earlier one: Braid shows that receipt and sends nothing. Your new answer stays in the composer, because the agent may ask something else by now. Enter sends it as a new action.
- The source accepted the earlier one but has not confirmed delivery: Braid says so, sends nothing and keeps the file. The next console reports the outcome once the source has one.
- The source never received it, and you repeat the same request: Braid sends under the same ID, so a late first attempt still has one effect.
- The source never received it, and it declines the repeat too: Braid keeps the first file, because the first attempt can still arrive. When Fleet declined it because the lane changed (exit 76), or could not find or reach the lane, the ID is spent: Braid never sends under it again, also when the lane matches again, and your next try gets a new ID after a new read of the lane. If it arrived meanwhile, Braid shows that receipt instead. If the source cannot be asked again, Braid says that it does not know whether the first attempt arrived.
- The source never received it, and your text or the source's revision differs: Braid sends the new request under its own ID and keeps the earlier file. If the first attempt arrives late after all, Braid reports it.
- The source cannot tell yet whether an earlier stop finished: Braid says so once, sends nothing and keeps the file. Confirm again to send a new stop.
- An older source keeps no receipt of a stop: Braid sends the new one.
- The source cannot be reached: nothing is sent, and your answer stays in the composer.

| Producer | Refuses an outdated view | Same ID acts once | Receipt lookup |
| --- | --- | --- | --- |
| Fleet that reports a `revision` on each row | Yes, when it accepts the answer or stop | Yes | Yes |
| Fleet whose `revision` on a row is empty | It cannot tell this prompt from the next, so Braid offers only to open the lane | – | – |
| Older Fleet, without that field | No | Answers only | Answers only |
| Discovery workers | No | Within one console | No, so Braid saves no ID and says when delivery is unknown |

An outdated view means the agent changed after you looked: the action is declined, nothing happens, and the next refresh shows the current row. If the agent still takes an answer, yours stays in the composer, now under the current question; Enter sends it there. Fleet compares when it accepts the message. A follow-up that it queues behind a running turn or an open prompt is delivered later, whatever the agent does in between.

Braid calls a lane stopped only when Fleet's receipt says so and the lane has left `fleet attention`. An exit status proves nothing, and some Fleet versions recorded a stop although they could not see whether the lane ended. While the lane is listed, or the list cannot be read, Braid says that Fleet cannot tell yet and asks again for two minutes; the next console asks once more. When the lane is gone but Fleet recorded no end, as after a `fleet stop` that died halfway, Braid says exactly that and closes the matter. A new lane under the same name has another run ID, so it does not keep the old stop open. Only a lane that Fleet names by its pane, not by a run ID, can still do that, until the file is deleted after seven days.

For a run Braid hosts, `attention.since` in `braid-state.json` tells one request from the next: it changes when the run starts to wait for another question, permission or plan, also when several are open at once and one is answered. Fleet makes it part of the `revision` of a Braid lane. Two cases stay open. While a run streams, Braid updates the file at most once a second. A prompt inside a runner's own terminal has no ID, so two such prompts within one update look the same.

## Secret answers

When the asker marks an answer secret, the row says **Secret answer** and offers no message, whatever the source lists. Open the agent and type it into its own prompt. The mark comes from the asker's own field type, so it holds for a word that looks ordinary. A run Braid hosts passes the mark to its supervisor as `attention.secret` in `braid-state.json`, and `braid agents --json` reports it as `answerSecret`, for a lane and for a conversation of the current workspace alike.

Queue messages go to the selected producer as ordinary text. Drafts are masked while editing. Braid refuses text changed by its credential or terminal sanitizer before dispatch. Use a credential reference or the original protected interaction for secret values.
