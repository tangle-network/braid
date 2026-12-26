import type { InteractionRequest, InteractionResponse } from '@tangle-network/agent-interface'
import { checkInteractionResponse } from '../../app/interaction-response.js'
import type {
  BraidIntent,
  InteractionResponseValue,
  UiDispatchResult,
} from '../../views/shared/intents.js'
import type { UiDispatchContext } from './ui-dispatch-context.js'
import { FIXTURE_INTERACTION } from './ui-fixtures.js'
import { projectInteractionReceipt } from './ui-interaction-receipt.js'
import { dispatchRunInput } from './ui-send-dispatch.js'

export type CoreIntent = Exclude<
  BraidIntent,
  { readonly type: 'run-command' | 'headless-command' } | { readonly type: 'refresh-supervision' }
>

/** Routes operations that are not command names or headless catalog entries. */
export async function dispatchCoreIntent(
  intent: CoreIntent,
  context: UiDispatchContext,
): Promise<UiDispatchResult> {
  switch (intent.type) {
    case 'send':
      return dispatchRunInput(intent, context.app)
    case 'cancel-run': {
      const receipt = await context.app.cancelRun({
        operationId: intent.operationId,
        ...(intent.runId ? { runId: intent.runId } : {}),
        ...(intent.reason === undefined ? {} : { reason: intent.reason }),
        terminalStatus: 'aborted',
      })
      return {
        kind: 'accepted',
        operationId: receipt.operationId,
        runId: receipt.runId,
        control: 'cancel',
        replayed: receipt.replayed,
        outcome: receipt.acknowledgement.outcome,
        revision: context.app.state().revision,
        completion: receipt.completion.then(() => undefined),
      }
    }
    case 'focus-run': {
      const state = context.app.focusRun({
        operationId: intent.operationId,
        runId: intent.runId,
      })
      return {
        kind: 'accepted',
        operationId: intent.operationId,
        runId: intent.runId,
        revision: state.revision,
      }
    }
    case 'open-surface':
      if (
        intent.surface === 'graph' &&
        (intent.remoteEndpointEnv !== undefined || intent.discoveryRunId !== undefined)
      ) {
        const workspace = context.app.state().workspace
        if (workspace === null)
          throw new Error('Initialize a workspace before observing a remote Runtime tree')
        await context.app.intelligence.supervisor.snapshot({
          rootDir: workspace,
          ...(intent.remoteEndpointEnv === undefined
            ? {}
            : { remoteEndpointEnv: intent.remoteEndpointEnv }),
          ...(intent.discoveryRunId === undefined ? {} : { discoveryRunId: intent.discoveryRunId }),
        })
      }
      context.setSelectedSurface(
        intent.surface === 'settings' ? 'details' : intent.surface,
        intent.query,
      )
      context.notify()
      return { kind: 'accepted', revision: context.app.state().revision }
    case 'shutdown': {
      if (!intent.operationId) {
        return {
          kind: 'error',
          code: 'OPERATION_ID_REQUIRED',
          message: 'shutdown requires operationId',
          retryable: false,
        }
      }
      const receipt = context.app.shutdown({
        ...(intent.closeOwnedBridgeSessions ? { closeOwnedBridgeSessions: true } : {}),
        operationId: intent.operationId,
        ...(intent.mode === undefined ? {} : { mode: intent.mode }),
      })
      return {
        kind: 'accepted',
        operationId: receipt.operationId,
        revision: receipt.revision,
        replayed: receipt.replayed,
        completion: receipt.completion.then(() => undefined),
      }
    }
    case 'resize':
      return { kind: 'accepted', revision: context.app.state().revision }
    case 'set-draft': {
      const result = await context.app.conversations.drafts.set({
        operationId: intent.operationId,
        text: intent.text,
        ...(intent.conversationId === undefined ? {} : { conversationId: intent.conversationId }),
        ...(intent.branchId === undefined ? {} : { branchId: intent.branchId }),
      })
      return {
        kind: 'accepted',
        operationId: intent.operationId,
        revision: context.app.state().revision,
        replayed: result.replayed,
        data: result.draft,
      }
    }
    case 'respond-interaction':
      return dispatchInteractionResponse(intent, context)
    case 'create-interaction-automation':
      return dispatchInteractionAutomation(intent, context)
    case 'queue':
      return dispatchRunInput(intent, context.app)
    case 'steer': {
      const receipt = await context.app.steer({
        operationId: intent.operationId,
        text: intent.text,
        ...(intent.runId === undefined ? {} : { runId: intent.runId }),
      })
      return {
        kind: 'accepted',
        operationId: receipt.operationId,
        runId: receipt.runId,
        control: 'steer',
        replayed: receipt.replayed,
        outcome: receipt.acknowledgement.outcome,
        revision: context.app.state().revision,
        completion: receipt.completion.then(() => undefined),
      }
    }
    default: {
      const exhaustive: never = intent
      return exhaustive
    }
  }
}

async function dispatchInteractionAutomation(
  intent: Extract<BraidIntent, { readonly type: 'create-interaction-automation' }>,
  context: UiDispatchContext,
): Promise<UiDispatchResult> {
  if (!context.app.canRespondToInteractions(intent.runId)) {
    return {
      kind: 'unavailable',
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'The current runtime cannot acknowledge interaction responses',
    }
  }
  const run = context.app.state().runs.find((candidate) => candidate.id === intent.runId)
  const interaction = run?.interactions.find(
    (candidate) => candidate.request.id === intent.interactionId,
  )
  if (interaction === undefined) {
    return {
      kind: 'error',
      code: 'UNKNOWN_INTERACTION',
      message: 'The interaction is no longer available',
      retryable: false,
    }
  }
  const response = responseForIntent(interaction.request, intent.interactionId, intent.response)
  if (response?.outcome !== 'accepted') {
    return {
      kind: 'unavailable',
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'Only accepted non-secret responses can become automation rules',
    }
  }
  const checked = checkInteractionResponse(interaction.request, response)
  if (checked.containsSecret || checked.publicData === undefined) {
    return {
      kind: 'unavailable',
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'Secret responses remain manual and are never stored in automation rules',
    }
  }
  const receipt = await context.app.automation.create({
    operationId: intent.operationId,
    ruleId: intent.ruleId,
    runId: intent.runId,
    interactionId: intent.interactionId,
    answer: checked.publicData,
    responseScope: intent.responseScope,
    confirmPersistent: intent.confirmPersistent,
    creationSource: 'manual',
  })
  return {
    kind: 'accepted',
    operationId: receipt.operationId,
    revision: receipt.revision,
    replayed: receipt.replayed,
    data: receipt.rule,
    notice: `Automation rule ${receipt.ruleId} ${receipt.replayed ? 'replayed' : 'created'}`,
  }
}

async function dispatchInteractionResponse(
  intent: Extract<BraidIntent, { readonly type: 'respond-interaction' }>,
  context: UiDispatchContext,
): Promise<UiDispatchResult> {
  if (
    context.fixture === 'interaction' &&
    !context.interactionResolved() &&
    intent.runId === FIXTURE_INTERACTION.runId &&
    intent.interactionId === FIXTURE_INTERACTION.interactionId
  ) {
    context.markInteractionResolved()
    context.notify()
    return {
      kind: 'accepted',
      operationId: intent.operationId,
      revision: context.app.state().revision,
      completion: Promise.resolve(),
    }
  }

  if (!context.app.canRespondToInteractions(intent.runId)) {
    return {
      kind: 'unavailable',
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'The current runtime cannot acknowledge interaction responses',
    }
  }

  const run = context.app.state().runs.find((candidate) => candidate.id === intent.runId)
  const interaction = run?.interactions.find(
    (candidate) => candidate.request.id === intent.interactionId,
  )
  if (!interaction) {
    return {
      kind: 'error',
      code: 'UNKNOWN_INTERACTION',
      message: 'The interaction is no longer available',
      retryable: false,
    }
  }
  const response = responseForIntent(interaction.request, intent.interactionId, intent.response)
  if (!response) {
    return {
      kind: 'unavailable',
      code: 'CAPABILITY_UNAVAILABLE',
      reason: 'This interaction only permits decline or cancel',
    }
  }
  const receipt = await context.app.respondInteraction({
    operationId: intent.operationId,
    runId: intent.runId,
    interactionId: intent.interactionId,
    response,
  })
  return projectInteractionReceipt(receipt, () => context.app.state().revision)
}

function responseForIntent(
  request: import('@tangle-network/agent-interface').InteractionRequest,
  interactionId: string,
  value: InteractionResponseValue,
): InteractionResponse | undefined {
  if (value.outcome === 'cancel') return { id: interactionId, outcome: 'cancelled' }
  if (request.kind !== 'question' && request.kind !== 'permission') return undefined
  if (value.outcome === 'deny' || value.outcome === 'reject' || value.outcome === 'revise')
    return { id: interactionId, outcome: 'declined' }
  if (!['accept', 'once', 'session', 'persistent'].includes(value.outcome)) return undefined
  if (value.data !== undefined) {
    const data: Record<string, string | number | boolean | string[]> = {}
    for (const [key, item] of Object.entries(value.data)) {
      data[key] = Array.isArray(item) ? item.map(String) : (item as string | number | boolean)
    }
    return { id: interactionId, outcome: 'accepted', data }
  }
  const rawValue = 'value' in value ? value.value : undefined
  const field = request.answerSpec.fields[0]
  if (request.kind === 'permission') {
    const grant = permissionGrant(value.outcome, rawValue, field)
    return grant === undefined
      ? undefined
      : { id: interactionId, outcome: 'accepted', data: { grant: [grant] } }
  }
  if (!field || rawValue === undefined) return { id: interactionId, outcome: 'accepted' }
  const fieldValue = field.type === 'select' ? [String(rawValue)] : rawValue
  return { id: interactionId, outcome: 'accepted', data: { [field.name]: fieldValue } }
}

/** A scope key picks its grant; a chosen value must be one of the request's declared options. */
function permissionGrant(
  outcome: InteractionResponseValue['outcome'],
  value: unknown,
  field: InteractionRequest['answerSpec']['fields'][number] | undefined,
): string | undefined {
  if (outcome === 'once') return 'allow_once'
  if (outcome === 'session') return 'allow_session'
  if (outcome === 'persistent') return 'allow_always'
  if (value === undefined || value === true) return 'allow_once'
  if (typeof value !== 'string' || field?.type !== 'select') return undefined
  return field.options.some((option) => option.value === value) ? value : undefined
}
