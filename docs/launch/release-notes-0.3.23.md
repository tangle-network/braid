# Braid 0.3.23 release notes

One install now brings the CLI Bridge. On a CLI Bridge connection, Claude Code and Codex gain steering, attachments, child tasks, the runner's own commands, plan mode and resume of a session the runner already holds. A native terminal session keeps its transcript and says when its runner waits for you.

## Install and first run

- **One install.** `npm install --global @tangle-network/braid` brings the CLI Bridge, and Braid starts the Bridge it was installed with. Before, an install with no `cli-bridge` on `PATH` stopped at "A CLI Bridge must be installed or running" (#377, #383).
- **One confirm.** When a runner is signed in and the local Bridge is healthy, setup opens on the review screen with that runner and its preferred model preselected. With only OpenCode and no account, it preselects OpenCode's keyless default model. A signed-out or missing runner is never preselected, and each failure on this path names its fix. On headless Linux the confirm creates the database key file (#377, #383, #389).

## Claude Code and Codex on a CLI Bridge connection

- **Steer a running turn.** `/steer <text>`, Alt+S in the composer and the rpc `steer` command send guidance to the running turn and answer after the Bridge acknowledges it. Before, every CLI Bridge connection refused a steer (#374).
- **Attachments.** The composer and rpc `send` and `queue` (`params.parts`) carry images and files by absolute path. A connection that does not advertise the part type answers `ATTACHMENTS_UNSUPPORTED` (#374).
- **Child tasks.** A runner's subagents appear under the turn that started them, in the supervision view and in rpc as `view.messages[].childTasks` (#374).
- **The runner's own commands.** Commands the runner advertises appear in the composer's command list and in rpc as `runnerCommands`. A turn that names one reaches the runner as typed. Braid lists only what the runner reports and guesses none (#374, #392, #398).
- **Plan mode.** A plan turn runs in the runner's own plan mode when the connection advertises it. Before, the runner worked in its ordinary mode and could write files (#392).
- **Resume a session the runner already holds.** `/new --session <id> [title]` and rpc `new_conversation` with `params.nativeSessionId` continue a Claude Code session or a Codex thread from Braid. Start Braid in the directory the session was started in. A connection that cannot resume refuses that conversation's first turn and says why (#384, #392).
- **Pick the session from a list.** Typing `/new --session ` lists the sessions the runner started in the workspace, with each one's title and last update; the start of an id narrows the list. rpc `native_sessions` answers the same list. A Bridge that does not run with its user's own configuration says it cannot list them (#401).
- **Queued input is kept.** A message sent while the first run still awaits admission queues onto that run. Before, the second send failed with `RUN_ACTIVE` and was dropped (#367).
- **Deleting a conversation closes its Bridge session.** Before, nothing closed it, and each deleted conversation kept one runner process and one of the Bridge's executor slots (4 by default) (#387).

Steering, queued input, child tasks, plan mode, attachments and resume by id were run live with Claude Code on a local CLI Bridge. Codex on a subscription sign-in was not run live for this release.

## Cost

- **An estimate reads as an estimate.** A runner signed in with a subscription reports what its tokens would cost at list price; nobody is billed that amount. Where Braid holds such a figure, the status line shows it as `~$0.42 est. · not billed on a seat` at 80 columns, and the run summary and rpc (`runs[].costLabel`, `runs[].costNote`, `sessionUsage.cost`) say the same. A CLI Bridge run does not carry the estimate yet; that arrives with a later provider version (#397).

## Native terminal sessions

- **A transcript and a waiting state.** `/interactive` passes the runner's own terminal through. Braid now journals that session's messages, tool calls and cost, and marks the run `waiting` while the runner sits at its prompt (#378).
- **A quiet session stays live.** A session that sent no event for 45 seconds was journaled as lost while its user typed in it. It now stays live (#380).
- **Every conversation that waits for you says so**, in the work strip, the status line, the conversation list and rpc, with the reason: `permission`, `question`, `plan`, or `input` for a runner at its own prompt (#382).
- **Leave and attach again.** A session left with Ctrl+] and attached again, more than once in the same Braid process, keeps journaling what the runner does (#385).

## Supervision

- **Attach a Discovery run by id.** `/graph --discovery RUN` (rpc `refresh_supervision` with `discoveryRunId`) attaches the run, and steer and cancel reach its workers through Runtime's own control (#376, #393).

## Verification

- **Capability matrix.** `pnpm test:live:capabilities` drives the packed Braid through `braid rpc` and reports 17 runner capabilities for each runner (Claude Code, Codex, Pi, OpenCode), place (local CLI Bridge, retained Tangle Sandbox) and route (structured, native terminal): 272 cells (#375, #381, #388).

## Known issues

- **Changing the model mid-conversation on a local CLI Bridge connection is refused.** The turn answers `CONTEXT_TRANSFER_UNKNOWN` ("The selected destination provider does not support retry-safe portable context transfer"). A Bridge session is bound to one model, so a change of model carries the conversation into a new session, and the Bridge does not report that it can do that for Claude Code 2.1.346. OpenCode and Pi sessions on the Bridge are refused the same way. Until the fix, start a new conversation on the other model. The fix is planned for 0.3.24.

## CLI Bridge 0.4.3

Braid installs CLI Bridge 0.4.3 (was 0.4.2).

- **A Bridge on its user's own configuration accepts a client's session.** It used to refuse a session create over a digest it had changed itself. Resume of a runner's own session and child tasks need that configuration.
- **A Claude Code terminal session reads as waiting after its first answer.** It used to say so only from the second turn on.
- **Codex.** Retained Codex sessions gain question and plan interactions, plan mode, image input, the runner's commands, skills, compaction, child tasks, and two sessions side by side on one sign-in.
