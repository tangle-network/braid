# Braid 0.3.26 release notes

A failed run now says why, in the transcript of a CLI Bridge run and in the state file that other programs read. Braid installs `@tangle-network/agent-provider-cli-bridge` 2.0.40.

## Failed runs

- **A failed CLI Bridge run shows the Bridge's own cause.** A run that failed inside a live runner session read `failed: cli-bridge run ended error`, whatever went wrong. With provider 2.0.40 the transcript carries what the Bridge recorded, for example `cli-bridge: Model not found: opencode/braid-first-turn-absent-model.` for a model id nobody serves.
- **The state file keeps the cause beside the code.** `braid-state.json`, which Braid writes beside its configuration file for programs that supervise it, reported a failed run as `"error": "RUNTIME_FINAL_ERROR"` and nothing else. A failed run now also carries `reason`: the cause the transcript shows, in one line with secrets redacted, or `null` when the provider recorded none. `error` is unchanged, so a program that reads only the code keeps working.

  ```json
  {"schema":"braid.lane-state.v1","run":{"id":"run-…","status":"failed","error":"RUNTIME_FINAL_ERROR","reason":"cli-bridge: Model not found: opencode/braid-first-turn-absent-model."},"attention":null}
  ```

## Release checks

- **Each release runs a turn that has to fail.** After the new user's first turn, the same install runs one turn on a model id nobody serves and reads the state file: the failed run's `reason` has to name the refused model. This runs on Linux x64 and macOS arm64, on the candidate before publishing and on the registry package after.

## Known issues

These are unchanged from 0.3.25.

- **A model change on a live CLI Bridge session is refused.** Start a new conversation on the other model (`/new`), or set the model back (`/model <previous>`).
- **A subagent that Claude Code starts in the background can lose its reply.** When Claude Code starts a subagent in the background and ends its turn, the child task shows as completed and the subagent's reply does not reach the conversation. A subagent the runner waits for arrives with its reply.
