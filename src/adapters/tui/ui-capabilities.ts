import {
  activeRunForBranch,
  type BraidState,
  isLiveRunStatus,
  isRecoverableRun,
} from '../../domain/state.js'
import type { CapabilityMap } from '../../views/shared/models.js'
import type { UiFixture } from './ui-fixtures.js'

export const UNSUPPORTED = Object.freeze({
  'conversation.create': 'Conversation creation is not exposed by the current application core',
  'conversation.open': 'Conversation search is not exposed by the current application core',
  'run.runner': 'Runner overrides require the current profile compatibility helpers',
  'run.model': 'Model overrides require provider capabilities from the current connection',
  'run.effort': 'Effort overrides require provider capabilities from the current connection',
  'conversation.branch': 'Branch creation is not exposed by the current application core',
  'conversation.clone': 'Conversation cloning is not exposed by the current application core',
  'conversation.fork': 'Fork planning requires the current conversation and environment graph',
  'analysis.ask': 'Trace analysis requires the current agent-eval adapter',
  'analysis.recipe': 'Trace analysis recipes require the current agent-eval adapter',
  'analysis.compare': 'Comparisons require the current agent-eval adapter',
  'interaction.respond': 'Interaction response is not exposed by the current runtime adapter',
  'interaction.automation': 'Interaction automation requires the shared response contract',
  'run.interactive': 'Native terminal mode requires an interactive TUI and a supported provider',
  'run.attach': 'Native terminal attachment requires an interactive TUI and a retained session',
  'supervisor.worker.attach':
    'Worker terminal attachment requires the interactive TUI; Runtime retains the exact worker binding',
  'export.create': 'Redacted export is not exposed by the current storage adapter',
} satisfies Readonly<Record<string, string>>)

export function capabilityMap(
  state: BraidState,
  canCancel = true,
  fixture?: UiFixture,
  canRespond = false,
  /** The application's plain reason a send on the selected branch would be refused. */
  sendRefusal?: string,
): CapabilityMap {
  const selectedActive = activeRunForBranch(state, state.conversationId, state.branchId)
  const active = selectedActive !== undefined
  const focusedRun = state.focusedRunId
    ? state.runs.find((run) => run.id === state.focusedRunId)
    : undefined
  const focusedActive = focusedRun !== undefined && isLiveRunStatus(focusedRun.status)
  const focusedDetachedCancellation =
    focusedRun?.status === 'detached' && focusedRun.capabilities.controls.cancel
  const deterministicFixture = state.profile.model?.default === 'fixture/deterministic'
  const configuredConnection = state.selectedConnectionId !== null
  const capabilities: Record<
    string,
    {
      available: boolean
      source: 'provider' | 'runtime' | 'application' | 'local'
      reason?: string
    }
  > = {}
  for (const [key, reason] of Object.entries(UNSUPPORTED)) {
    capabilities[key] = { available: false, source: 'application', reason }
  }
  const completedRuns = state.runs.filter(
    (run) => run.complete && (run.status === 'completed' || run.status === 'failed'),
  )
  // Source resolution refuses a missing Braid run; a Runtime durable run needs none.
  const analysisReason =
    state.workspace === null ? 'Initialize a workspace before analyzing a run' : undefined
  capabilities['analysis.ask'] = analysisReason
    ? { available: false, source: 'application', reason: analysisReason }
    : { available: true, source: 'application' }
  capabilities['analysis.recipe'] = analysisReason
    ? { available: false, source: 'application', reason: analysisReason }
    : { available: true, source: 'application' }
  capabilities['analysis.compare'] =
    completedRuns.length < 2
      ? {
          available: false,
          source: 'application',
          reason: 'Two completed or failed runs are required for comparison',
        }
      : { available: true, source: 'application' }
  capabilities['analysis.cancel'] = state.analyses.some(
    (analysis) => analysis.status === 'preparing' || analysis.status === 'running',
  )
    ? { available: true, source: 'application' }
    : {
        available: false,
        source: 'application',
        reason: 'There is no running analysis to cancel',
      }
  capabilities['application.quit'] = { available: true, source: 'local' }
  capabilities['help.read'] = { available: true, source: 'local' }
  capabilities['profile.select'] = { available: true, source: 'application' }
  capabilities['connection.select'] = { available: true, source: 'application' }
  capabilities['settings.open'] = { available: true, source: 'application' }
  capabilities['activity.read'] = { available: true, source: 'local' }
  capabilities['graph.read'] = { available: true, source: 'local' }
  capabilities['feedback.read'] = { available: true, source: 'application' }
  capabilities['details.read'] = { available: true, source: 'local' }
  const hasWorkspace = state.workspace !== null
  // A remote tree is read-only unless its Discovery run handed over Runtime's control capability.
  const localSupervisors = new Set(
    state.supervisors
      .filter(
        (record) =>
          (record.remoteEndpointEnv === undefined && record.discoveryRunId === undefined) ||
          (record.remoteControl === true && record.conversationId === state.conversationId),
      )
      .map((record) => record.id),
  )
  const hasRunningWorker = state.workers.some(
    (worker) => worker.status === 'running' && localSupervisors.has(worker.supervisorId),
  )
  const hasRunningSupervisor = state.supervisors.some(
    (supervisor) =>
      supervisor.status === 'running' &&
      supervisor.remoteEndpointEnv === undefined &&
      supervisor.discoveryRunId === undefined,
  )
  capabilities['supervisor.refresh'] = hasWorkspace
    ? { available: true, source: 'runtime' }
    : {
        available: false,
        source: 'runtime',
        reason: 'Initialize a workspace before refreshing runtime supervision',
      }
  capabilities['supervisor.worker.steer'] = hasRunningWorker
    ? { available: true, source: 'runtime' }
    : {
        available: false,
        source: 'runtime',
        reason: 'There is no running supervised worker to steer',
      }
  capabilities['supervisor.worker.cancel'] = hasRunningWorker
    ? { available: true, source: 'runtime' }
    : {
        available: false,
        source: 'runtime',
        reason: 'There is no running supervised worker to cancel',
      }
  capabilities['supervisor.cancel'] = hasRunningSupervisor
    ? { available: true, source: 'runtime' }
    : {
        available: false,
        source: 'runtime',
        reason: 'There is no running supervisor to cancel',
      }
  capabilities['supervisor.worker.attach'] = {
    available: false,
    source: 'runtime',
    reason: UNSUPPORTED['supervisor.worker.attach'],
  }
  capabilities['interaction.respond'] = canRespond
    ? { available: true, source: 'runtime' }
    : {
        available: false,
        source: 'runtime',
        reason: UNSUPPORTED['interaction.respond'],
      }
  capabilities['interaction.automation'] = canRespond
    ? { available: true, source: 'application' }
    : {
        available: false,
        source: 'application',
        reason: UNSUPPORTED['interaction.automation'],
      }
  capabilities['draft.write'] =
    state.workspace === null
      ? {
          available: false,
          source: 'application',
          reason: 'Initialize a workspace before editing a draft',
        }
      : { available: true, source: 'application' }
  const conversationsAvailable = state.workspace !== null
  for (const capability of [
    'conversation.create',
    'conversation.open',
    'conversation.branch',
    'conversation.clone',
    'conversation.fork',
    'export.create',
  ]) {
    capabilities[capability] = conversationsAvailable
      ? { available: true, source: 'application' }
      : {
          available: false,
          source: 'application',
          reason:
            state.workspace === null
              ? 'Initialize a workspace first'
              : 'The workspace is not ready for conversation changes',
        }
  }
  capabilities['run.send'] =
    state.workspace !== null && !active && (deterministicFixture || configuredConnection)
      ? sendRefusal === undefined
        ? { available: true, source: 'provider' }
        : { available: false, source: 'provider', reason: sendRefusal }
      : {
          available: false,
          source: 'application',
          reason: active
            ? 'The agent is still working on your last message'
            : state.workspace === null
              ? 'Initialize a workspace before sending'
              : (sendRefusal ?? 'Configure a connection before sending'),
        }
  const runConfigurationAvailable =
    state.workspace !== null && (deterministicFixture || configuredConnection)
  for (const capability of ['run.runner', 'run.model', 'run.effort']) {
    capabilities[capability] = runConfigurationAvailable
      ? { available: true, source: 'application' }
      : {
          available: false,
          source: 'application',
          reason:
            state.workspace === null
              ? 'Initialize a workspace first'
              : 'Configure a connection before changing run settings',
        }
  }
  capabilities['run.cancel'] =
    (focusedActive && canCancel) || focusedDetachedCancellation
      ? { available: true, source: 'runtime' }
      : {
          available: false,
          source: 'runtime',
          reason: focusedActive
            ? 'This connection cannot confirm that it stopped the agent'
            : focusedRun?.status === 'detached'
              ? 'This connection cannot stop an agent that Braid has let go of'
              : 'The agent is not working on anything, so there is nothing to stop',
        }
  const focusedRecoverable =
    focusedRun !== undefined && isRecoverableRun(focusedRun) ? focusedRun : undefined
  const activeRun = focusedActive && focusedRecoverable === undefined ? focusedRun : undefined
  const recoverableRun = focusedRecoverable ?? [...state.runs].reverse().find(isRecoverableRun)
  // A message for a run Braid is reconnecting to waits behind it; nothing else may take it.
  const queueingRun = focusedRun?.status === 'reconnecting' ? focusedRun : activeRun
  capabilities['run.queue'] = queueingRun?.capabilities.controls.queue
    ? { available: true, source: 'provider' }
    : {
        available: false,
        source: 'provider',
        reason: active
          ? 'This agent cannot hold a message for later. Send it when the agent finishes'
          : 'The agent is not working on anything. Send it a message instead',
      }
  capabilities['run.steer'] = activeRun?.capabilities.controls.steer
    ? { available: true, source: 'provider' }
    : {
        available: false,
        source: 'provider',
        reason: active
          ? 'This agent cannot take a message while it works. Stop it first, or wait until it finishes'
          : 'The agent is not working on anything. Send it a message instead',
      }
  capabilities['run.detach'] = activeRun?.capabilities.streaming.detach
    ? { available: true, source: 'provider' }
    : {
        available: false,
        source: 'provider',
        reason: active
          ? 'This connection cannot leave the agent running without Braid'
          : 'The agent is not working on anything. Send it a message instead',
      }
  capabilities['run.reconnect'] =
    recoverableRun?.capabilities.streaming.replay &&
    recoverableRun.capabilities.events.cursor &&
    recoverableRun.capabilities.controls.recreate
      ? { available: true, source: 'provider' }
      : {
          available: false,
          source: 'provider',
          reason: recoverableRun
            ? 'This connection cannot pick the run up again. Send a message to carry on in this conversation'
            : active
              ? 'The agent is connected and working, so there is nothing to reconnect'
              : 'No run has lost its connection. Send a message to carry on',
        }
  capabilities['run.reconcile'] = recoverableRun?.capabilities.controls.status
    ? { available: true, source: 'provider' }
    : {
        available: false,
        source: 'provider',
        reason: recoverableRun
          ? 'This connection cannot say how the run ended. Check what it changed before you repeat it'
          : active
            ? 'The agent is still working, and Braid can see it. There is nothing to check'
            : 'Braid knows how every run here ended. There is nothing to check',
      }
  if (fixture === 'interaction') {
    capabilities['interaction.respond'] = { available: true, source: 'provider' }
  }
  if (fixture === 'fork') {
    capabilities['conversation.fork'] = { available: true, source: 'provider' }
  }
  if (fixture === 'analysis') {
    capabilities['analysis.ask'] = { available: true, source: 'application' }
  }
  if (fixture === 'comparison') {
    capabilities['analysis.compare'] = { available: true, source: 'application' }
  }
  return Object.freeze(capabilities)
}
