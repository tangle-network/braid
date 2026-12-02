# Fork preview

## Job

The fork preview explains the exact source boundary, destination, copied state, omitted state, capabilities, and cleanup plan before a fork mutates an external environment.

## Best simple implementation

Project the canonical fork plan into one immutable `ForkPreviewView`.

Render that view in `ForkPreviewPanel` without re-deriving capability or identity decisions.

Execute only the plan digest the user reviewed.

The preview names branches the way people do, never by id: `from main · 4 messages` and `to branch 2`.
Branch records carry no name, so `branchLabel` in `src/adapters/tui/ui-projection.ts` derives one: a conversation's first branch is `main` and later ones are `branch 2`, `branch 3` and so on, in creation order.
The work strip, branch picker and `/graph` use the same labels, the view model carries the selected branch's as `branchLabel`, and `/graph` titles turns by the message that started them and analyses by their question.
The plan, the RPC `plan_fork` result and the execution parameters keep the exact conversation and branch identifiers.

`/fork --connection <id>` selects an exact destination connection, including when the runner stays the same.
The preview names that connection and execution refuses a plan whose destination configuration changed.
RPC `plan_fork` and `execute_fork` accept the same `connectionId` field.
Selecting a destination does not establish that its provider supports portable context transfer; the provider must return a matching receipt before the destination branch is created.

`/fork --profile <ref>` selects a destination `AgentProfile` from the catalog `/profile list` shows; RPC `plan_fork` and `execute_fork` accept the same `profileRef` field.
The terminal and headless dispatchers resolve the reference with `ProfileActionService.resolveForFork` and pass the resolved profile to the planner; the reviewed execution parameters carry only the reference.
A profile change is always a cross-runner handoff, so the preview leads with `<destination profile>: new session with copied context`, which keeps the name visible at 40 columns, then shows the source and destination profile names and a `copied context` count of included, omitted, and transformed items from the canonical plan.
The plan's `profileSelection` binds the reference, profile identifier, source, and canonical digest; a changed or missing profile at execution refuses before any provider transfer.
Successful execution commits a `profile.snapshot.created` event and binds the new branch's `profileSnapshotId` before the branch can receive a turn.

Use the shared runtime and provider fork ports for external work.

Do not copy provider sessions, checkpoints, or workspaces inside the terminal client.

## Component map

| Component | Responsibility |
| --- | --- |
| `ForkPreviewPanel` | Present source, destination, boundaries, warnings, and confirm or cancel actions. |

The application fork planner owns plan creation and execution.

The provider owns the environment and checkpoint operations.

## Inputs and outputs

The panel receives a frozen plan with source conversation, branch, turn, run, provider session, environment, checkpoint, destination profile, destination connection, and destination workspace.

Unknown values remain explicit.

The TUI accepts one canonical confidential request as a JSON value after `--confidential` or `--confidential=`.

The request uses the strict `ConfidentialExecutionRequestSchema` fields `requested`, `tee`, `sealed`, `nonce`, `policy`, and `profileDigest`.

Duplicate flags, missing JSON, or invalid fields fail before planning.

Headless `plan_fork` and `execute_fork` accept the same `confidential` record and use the same parser.

The application validates the request before planning and includes the normalized request in the plan digest.

Confirmation emits the plan digest and a stable operation identifier.

Cancellation emits no external mutation.

## Fork kinds

A conversation branch keeps the same conversation and creates another branch.

A clone creates another Braid conversation from visible history.

A workspace fork keeps the same conversation, creates another branch, and creates a destination environment from a checkpoint.

A cross-runner fork keeps the same conversation, creates another branch, and starts a new runner session from portable history and workspace state without claiming native provider continuity.

The summary states that the conversation stays the same and the branch changes.

The source line names the conversation and source branch.

The destination line names the new branch; the conversation ID is omitted when it matches the source.

Workspace and cross-runner previews show their new environment or runner session only when the plan reports it available.
Unavailable plans say the workspace fork or context transfer is unavailable. Missing plan details remain unreported.

The /clone command creates a separate conversation and does not use this fork preview.

Confidential placement is an option on a workspace fork, not a separate fork kind.

The preview names the selected kind and its omitted state.

## Confidential availability

A requested confidential fork is allowed only when the selected completed run reports workspace branching, confidential branching, and confidential environment support, and the execution port provides an external attestation verifier.

The configured adapter capability must agree with the provider-backed source environment before Braid attempts the confidential fork.

Braid does not downgrade a confidential request to an ordinary workspace fork when any requirement is absent.

The installed Tangle provider `1.6.0` with Sandbox `0.45.0` always narrows `branching.confidential` to `false` because the deployed Tangle job carries no snapshot-restore inputs.

This is installed-provider behavior, not a live capability observation.

The selected adapter configuration refuses a new confidential workspace fork before child creation until those inputs are available.

LIVE-10's false-capability result is a safety/refusal variant, not confidential execution proof.

Its final resource census compares exact IDs and count within the selected connection and account view.

Resource status changes are observations only, and the census does not detect an effect created and deleted between observations.

Deterministic tests can supply the capability and verifier ports to exercise the success path, but they are not live provider evidence.

## Algorithms

Planning asks the selected provider for current capabilities.

Planning freezes source identity and the latest eligible checkpoint.

The plan keeps Braid conversation, branch, turn, run, and operation identifiers separate from provider session, environment, and checkpoint identifiers.

Execution recomputes the plan digest and refuses any changed source, destination, or confidential request.

Execution derives stable idempotency keys for checkpoint and destination creation from the operation identifier.

Restart first looks up each key before another external mutation.

Successful execution records destination identity and independent cleanup ownership.

## Failure and safety

Unsupported checkpoint or fork capability disables confirmation with one reason.

A confidential request also requires workspace branching, confidential environment support, and an attestation verifier.

The preview shows only the requested TEE and sealed requirement; it never renders nonce, policy, or profile-digest values.

The request is not proof of placement.

`confidentialVerified` becomes true only after the canonical attestation verifier accepts the provider evidence and its bindings.

Missing, mismatched, copied, or explicitly unverified attestation identity remains unverified.

A source change after preview returns a conflict and requires a new preview.

An unknown external result remains unknown until lookup resolves it.

Cleanup targets only the destination identifiers returned by the provider.

Credentials and checkpoint contents never appear in the view or capture.

## Performance

The preview renders a bounded list of facts and warnings.

Workspace data moves through the provider or Sandbox implementation, not through terminal memory.

## Proof

`test/cli-bridge-context-transfer.test.ts` exercises context transfer through published Runtime/provider packages and a real HTTP server. The existing `test:rpc:packed:deterministic` command exercises the shipped headless binary; protected live checks own workspace creation, attestation, and cleanup proof.

`test/profile-fork.test.ts` covers profile-changing forks: catalog resolution and refusal of unknown, untrusted, and unavailable references; digest binding and refusal of a changed profile file before transfer; the bound profile on the first and later turns; idempotent execution; restart, full journal replay, and encrypted SQLite reopen; legacy handoffs without a destination profile; headless `profileRef`; and keyboard accept, decline, and cancel at four terminal sizes.

`test/tui.test.ts` retains the consolidated Pi keyboard workflow; `test/profile-fork.test.ts` includes the fork review path.

The packed keyboard flow exercises the same panel with local fixtures; it is not live provider proof.

## Non-goals

The preview does not promise provider-session continuity across runners.

It does not display raw checkpoint data or provider-private fields.
