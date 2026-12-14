# Supervisor graph

## Job

The supervisor graph shows the runtime-owned tree of active supervisors and workers and routes supported controls to one exact worker.

## Best simple implementation

Read the canonical runtime supervisor snapshot through the shared Runtime API.

For a remote play, `/graph --remote-env NAME` attaches Runtime's protected read endpoint to the
current conversation. `NAME` names a process environment variable containing the `readOnly`
handle's JSON `{ "url": "...", "headers": { ... } }`, delivered by Runtime's `onReadReady`
callback. Keep that handoff outside profiles, journals and recordings. Braid persists only the
environment reference and the explicit conversation binding. A tree already attached to one
conversation cannot silently move to another.

For a Discovery run on this device, `/graph --discovery RUN` (RPC: `refresh_supervision.discoveryRunId`) attaches
the run by id with no exported variable. Braid asks the run's own supervisor for Runtime's read and control handles
over its owner-only socket (contract: disco `runner/run-handles.mjs`), keeps both in process memory and journals only
the run id. It never shells out to disco, reads a run directory or parses disco output. Reads go through
`connectRemoteSupervisor`; steer and cancel go through `connectRemoteSupervisorControl` and are offered only while
the run has handed over its control handle. The result is Runtime's own answer: a steer is `delivered` or names its
refusal, and a cancel is `cancelled`, `released` (a queued worker) or `not-live`. A repeated operation id returns the
first answer, because a remote steer is not replay-safe. A run on another machine is not covered.

The existing `refresh_supervision` RPC accepts `remoteEndpointEnv` to attach the same source and
`workerId` to select a projected agent. The graph reads the complete owned tree through
`connectRemoteSupervisor`; selecting an agent reads only its normalized live executor events.
Names, statuses and parent identities come from Runtime; parent edges establish structural
manager/worker roles. Braid does not relabel a display name as an authored profile. No harness output or
private supervisor file is parsed. Read-only remote capabilities never grant steer, cancel or attach; only a
Discovery run's control handle grants steer and cancel, and never attach.
The explicitly attached endpoint stays active for automatic refreshes; a selected agent always
resolves its own endpoint and conversation. Agents omitted by a later complete tree remain in
history with unknown status in both graph and details.

Remote live output is a bounded, process-local view, not durable transcript replay. Short partial
text has a replaceable sanitized preview; protected values split across pages are withheld before
preview or persistence. Braid keeps
Runtime cursors in memory, reports stream reset, expired history and unavailable capture, and
retains the last confirmed graph when the endpoint fails. Reopening uses the same environment
reference, so rotation can replace the protected value without rewriting the journal.

The protected LIVE-11 command provisions one Runtime-owned supervisor when no external run is supplied.

The Runtime provisioner creates the root, worker, acknowledger, and provider binding through its public APIs.

The provisioner returns exact identifiers and an owner-scoped cleanup function.

Project it into bounded `GraphNodeView` rows with stable supervisor, worker, run, and parent identifiers.

Render it through `GraphView` and the shared entity browser.

Dispatch steer or cancel through the runtime control API with a stable operation identifier.

Wait for the runtime acknowledgement and render its effect instead of treating request admission as success.

Reconnect by loading a fresh runtime snapshot and rereading the same operation identifier.

Use `attachWorker` only when an exact provider source exists and the runtime returns an opaque interactive handle.

Do not read `.agent/supervisor` files or infer control support from worker status text.

The protected command accepts `BRAID_SUPERVISOR_ROOT`, `BRAID_SUPERVISOR_ID`, and `BRAID_SUPERVISOR_WORKER` only as an all-or-nothing external-run override.

Those identifiers are not the normal path and Braid never cleans up an external run it does not own.

## Component map

| Component | Responsibility |
| --- | --- |
| `GraphView` | Filter and navigate the projected hierarchy and open node details. |
| `RuntimeSupervisorWatcher` | Read and refresh the Runtime-owned immutable snapshot. |
| `RuntimeSupervisorController` | Resolve one exact worker and route typed steer, cancel, and attach operations. |
| `SupervisorService` | Serialize projection commits and expose the supervisor port to the application. |
| `RuntimeSupervisorProvisioner` | Ask Runtime to create one owned proof run and validate its cleanup receipt. |

The runtime owns graph reads, control reconciliation, and live worker state.

## Inputs and outputs

Each node includes kind, stable identifier, parent, depth, status, label, spend, timing, and declared actions.

Graph edges contain explicit source and destination identifiers.

Steer and cancel intents include the source Braid run, supervisor, worker, payload, and operation identifier.

The component renders the recorded control outcome after runtime reconciliation.

Steer acknowledgement includes the matching request digest, exact worker, and delivered effect.

Cancellation acknowledgement includes the matching operation, proven terminated worker identifiers, and effect.

Terminal takeover exposes only the runtime handle or the runtime's explicit unavailable reason.

## Hierarchy and refresh

Projection keeps required ancestors for every retained recent worker.

Sibling order follows the runtime snapshot order and stable recency rules.

Two Braid runs keep separate supervisor bindings even when snapshot order changes.

Refresh ignores an unchanged snapshot and stops when the graph closes.

Selection remains on the same node identifier across refreshes.

Reconnect never reuses a stale local control result as a new effect.

## Capability behavior

Steer appears only when the runtime reports steer support for that worker.

A retained interactive Braid run steers through Runtime `sendPrompt` from any process; each accepted steer is one turn on the `agent-runtime-top` canvas ([runtime contracts](../04-runtime-contracts.md)).
The observing TUI retains its stream while another process reads and requests steering for the same run.
Startup and implicit shutdown leave another live process's observations alone. Journal transitions
synchronize foreign receipts before the owner's next event. Steer has a separate acknowledgement
deadline; a late acceptance settles its receipt without aborting delivery or changing run status.
The native presenter offers its provider claim through Runtime's explicit local delegation; a
second process accepts the exact holder and generation, preserving attached input and resize.
Runtime keeps full-control authority private to trusted local processes; observer exports grant
no authority. Braid does not cache or share claims. A failed send is not resent under a new claim.
[Runtime issue 2230](https://github.com/tangle-network/agent-runtime/issues/2230) and the attached
LIVE-08 recording supply the producer and consumer proof.

Cancel appears only when the runtime reports cancellation support.

Attach appears in the interactive TUI when at least one projected worker is running.

Braid resolves the selected projected identifiers back to Runtime identifiers before attachment.

Runtime rereads the exact durable worker binding and returns an opaque handle or a named unavailable reason.

Braid claims control, suspends its own screen, forwards terminal input and resize, and restores the same screen after detach.

The JSONL interface keeps attachment unavailable because it cannot present a native terminal.

If Runtime reports that the selected provider supports terminal takeover, LIVE-11 requires a successful exact attach.

A failed attach never becomes a simulated terminal row.

The disabled action includes that exact reason.

An available attach result carries the exact provider-owned process handle, not a reconstructed display row.

## Failure and safety

An unavailable runtime read preserves the last confirmed snapshot and shows stale status.

An unknown control result remains unknown until the runtime reports a terminal outcome.

Duplicate controls reconcile by operation identifier.

A control can never target a row by display position.

Worker output and labels are sanitized before display.

An admitted request without an acknowledgement remains queued or unknown.

The graph never reports delivered steering or cancellation without the matching Runtime effect.

## Performance

Projection retains a bounded recent set plus required ancestors.

Graph filtering and layout remain linear in the bounded set.

Refresh uses one subscription or bounded poll per open surface.

## Proof

Tests cover hierarchy, cycles, missing parents, two supervisors, status updates, spend, steer, cancel, exact attach, unavailable actions, restart, and unchanged refresh.

The deterministic supervisor fixture exercises the same public Runtime API shape without creating supervisor files.

Live proof provisions a real root and worker through Runtime, then requires a stream, a changed spend observation, acknowledged steering, proven cancellation, and a fresh reconnect snapshot.

The release check records terminal takeover as attached or unavailable and never treats an unavailable provider as an attachment.

An owned proof run must return a completed cleanup receipt with terminal root and worker status, `resourcesReleased: true`, and no remaining resources.

The receipt validator binds cleanup to the provisioned root, supervisor, and worker identifiers.

Cleanup runs after a passing proof and after every failed observation or control attempt.

The proof records configured external runs as `not-owned` and records the owner-scoped cleanup receipt for provisioned runs.

Runtime provisioner contract:

```text
provisionSupervisor({ invocationId, task, profile, workerEnvironment?, workspaceDir?,
                      timeoutMs, pollMs, connection })
  -> { rootDir, supervisorId, workerId, providers?, terminalTakeover, cleanup() }
cleanup()
  -> { status: "completed", rootDir, supervisorId, workerId,
       supervisorStatus, workerStatus, resourcesReleased: true, remainingResources: [] }
```

The Braid LIVE-11 caller resolves its task, canonical profile, and provider connection before it calls Runtime.

The task is the initial worker assignment and remains caller-owned.

The profile is the canonical `AgentProfile` supplied by the caller.

The connection is either a provider or client object, or an explicit endpoint and API key.

`workerEnvironment` carries generic provider create fields such as workspace, name, and metadata.

Runtime does not receive Braid environment keys or resolve Braid credentials and endpoints.

The Braid caller may use `https://sandbox.tangle.tools` as its endpoint default, but it passes the resolved endpoint and credential to Runtime explicitly.

The Runtime owns all supervisor files and provider resources created by this contract.

## Non-goals

Braid does not implement a supervisor, agent loop, worker process, or attach transport.

The graph does not equate a branch, run, worker, and provider session.

Native harness children are separate read-only rows in the [activity browser](activity.md), projected from shared `ChildTaskEvent` observations. They are never inserted into the Runtime worker graph or given worker controls.
