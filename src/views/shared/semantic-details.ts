import type {
  AnalysisFinding,
  AnalysisModelCallRecord,
  AnalysisRecord,
} from '../../domain/entities.js'
import { runOutcomeDetail } from '../../domain/provider-values.js'
import type { BraidState } from '../../domain/state.js'
import { analysisModelCallLine, analysisModelCallView } from './analysis-model-call-presentation.js'
import { environmentView } from './environment-presentation.js'
import { redactStructuredValue, sanitizeTerminalText, sanitizeTitle } from './sanitize.js'
import { ensureEntityExists, graphEdgesForEntity, queryGraph } from './semantic-graph.js'
import { assertNodeType, SemanticQueryError } from './semantic-query-scope.js'
import type {
  DetailsQueryResult,
  SemanticDetailField,
  SemanticNodeType,
} from './semantic-query-types.js'

function safe(value: string): string {
  return sanitizeTerminalText(value)
}

function title(value: string): string {
  return sanitizeTitle(value) || '[untitled]'
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return safe(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === undefined || value === null) return ''
  if (Array.isArray(value)) {
    const values = value.map(textValue).filter(Boolean)
    return value.every((entry) => typeof entry === 'string') ? values.join('\n') : values.join(', ')
  }
  return '[structured value]'
}

function fields(data: Readonly<Record<string, unknown>>): SemanticDetailField[] {
  return Object.entries(data)
    .filter(([, value]) => value !== undefined)
    .map(([label, value]) => ({ label, value: textValue(value) }))
}

function safeFinding(finding: AnalysisFinding): Readonly<Record<string, unknown>> {
  return {
    id: finding.id,
    text: safe(finding.text),
    ...(finding.recommendedAction === undefined
      ? {}
      : { recommendedAction: safe(finding.recommendedAction) }),
    ...(finding.validationPlan === undefined
      ? {}
      : { validationPlan: safe(finding.validationPlan) }),
    ...(finding.metadata === undefined
      ? {}
      : { metadata: redactStructuredValue(finding.metadata) }),
    ...(finding.severity === undefined ? {} : { severity: finding.severity }),
    ...(finding.confidence === undefined ? {} : { confidence: finding.confidence }),
    quoted: finding.quoted,
    ...(finding.supportError === undefined ? {} : { supportError: safe(finding.supportError) }),
    citations: finding.citations.map((citation) => ({
      id: citation.id,
      ...(citation.span === undefined
        ? {}
        : { span: { traceId: safe(citation.span.traceId), spanId: safe(citation.span.spanId) } }),
      ...(citation.eventId === undefined ? {} : { eventId: citation.eventId }),
      ...(citation.messageId === undefined ? {} : { messageId: citation.messageId }),
      ...(citation.partId === undefined ? {} : { partId: citation.partId }),
      ...(citation.start === undefined ? {} : { start: citation.start }),
      ...(citation.end === undefined ? {} : { end: citation.end }),
      ...(citation.quote === undefined ? {} : { quote: safe(citation.quote) }),
    })),
  }
}

function modelCallLines(
  modelCalls: readonly AnalysisModelCallRecord[] | undefined,
): readonly string[] {
  if (modelCalls === undefined) return ['model calls unknown']
  if (modelCalls.length === 0) return ['no model calls recorded']
  return modelCalls.map((call) => analysisModelCallLine(analysisModelCallView(call)))
}

function analysisData(analysis: AnalysisRecord): Readonly<Record<string, unknown>> {
  return {
    id: analysis.id,
    ...(analysis.analysisRunId === undefined ? {} : { analysisRunId: analysis.analysisRunId }),
    source: {
      ...(analysis.source.runtimeRun === undefined
        ? {}
        : { runtimeRun: analysis.source.runtimeRun }),
      conversationId: analysis.source.conversationId,
      branchId: analysis.source.branchId,
      ...(analysis.source.runId === undefined ? {} : { runId: analysis.source.runId }),
      ...(analysis.source.throughMessageId === undefined
        ? {}
        : { throughMessageId: analysis.source.throughMessageId }),
      ...(analysis.source.trace === undefined
        ? {}
        : {
            trace: {
              id: analysis.source.trace.id,
              provider: analysis.source.trace.provider,
              digest: analysis.source.trace.digest,
            },
          }),
      digest: analysis.source.digest,
      complete: analysis.source.complete,
      ...(analysis.source.missingHistory === undefined
        ? {}
        : { missingHistory: analysis.source.missingHistory }),
    },
    ...(analysis.question === undefined ? {} : { question: safe(analysis.question) }),
    ...(analysis.recipe === undefined ? {} : { recipe: safe(analysis.recipe) }),
    ...(analysis.analystProfileId === undefined
      ? {}
      : { analystProfileId: analysis.analystProfileId }),
    ...(analysis.analystProfileDigest === undefined
      ? {}
      : { analystProfileDigest: analysis.analystProfileDigest }),
    status: analysis.status,
    ...(analysis.error === undefined ? {} : { error: safe(analysis.error) }),
    findings: analysis.findings.map(safeFinding),
    ...(analysis.request === undefined ? {} : { request: redactStructuredValue(analysis.request) }),
    ...(analysis.provenance === undefined
      ? {}
      : { provenance: redactStructuredValue(analysis.provenance) }),
    ...(analysis.analysts === undefined
      ? {}
      : { analysts: redactStructuredValue(analysis.analysts) }),
    modelCalls: modelCallLines(analysis.modelCalls),
    ...(analysis.usage === undefined
      ? {}
      : {
          usage: {
            input: analysis.usage.input,
            output: analysis.usage.output,
            tokensKnown: analysis.usage.tokensKnown !== false,
            ...(analysis.usage.reasoning === undefined
              ? {}
              : { reasoning: analysis.usage.reasoning }),
            ...(analysis.usage.costUsd === undefined ? {} : { costUsd: analysis.usage.costUsd }),
            ...(analysis.usage.estimatedCostUsd === undefined
              ? {}
              : { estimatedCostUsd: analysis.usage.estimatedCostUsd }),
            usdKnown: analysis.usage.usdKnown !== false && analysis.usage.costUsd !== undefined,
            ...(analysis.usage.model === undefined ? {} : { model: safe(analysis.usage.model) }),
          },
        }),
    ...(analysis.costUsd === undefined ? {} : { costUsd: analysis.costUsd }),
    ...(analysis.wallTimeMs === undefined ? {} : { wallTimeMs: analysis.wallTimeMs }),
    createdAt: analysis.createdAt,
    updatedAt: analysis.updatedAt,
  }
}

function dataFor(
  state: BraidState,
  type: SemanticNodeType,
  id: string,
): Readonly<Record<string, unknown>> | undefined {
  switch (type) {
    case 'conversation': {
      const conversation = state.conversations.find((candidate) => candidate.id === id)
      if (conversation === undefined) return undefined
      return {
        id: conversation.id,
        workspaceId: conversation.workspaceId,
        title: safe(conversation.title),
        activeBranchId: conversation.activeBranchId,
        ...(conversation.profileId === undefined ? {} : { profileId: conversation.profileId }),
        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt,
        archived: conversation.archived,
        ...(conversation.deletedAt === undefined ? {} : { deletedAt: conversation.deletedAt }),
        retention: conversation.retention,
      }
    }
    case 'branch': {
      const branch = state.branches.find((candidate) => candidate.id === id)
      if (branch === undefined) return undefined
      return {
        id: branch.id,
        conversationId: branch.conversationId,
        ...(branch.source === undefined ? {} : { source: branch.source }),
        ...(branch.profileId === undefined ? {} : { profileId: branch.profileId }),
        ...(branch.profileSnapshotId === undefined
          ? {}
          : { profileSnapshotId: branch.profileSnapshotId }),
        ...(branch.connectionId === undefined ? {} : { connectionId: branch.connectionId }),
        overrides: {
          ...(branch.overrides.runner === undefined
            ? {}
            : { runner: safe(branch.overrides.runner) }),
          ...(branch.overrides.model === undefined ? {} : { model: safe(branch.overrides.model) }),
          ...(branch.overrides.effort === undefined ? {} : { effort: branch.overrides.effort }),
          ...(branch.overrides.mode === undefined ? {} : { mode: safe(branch.overrides.mode) }),
        },
        ...(branch.bindingId === undefined ? {} : { bindingId: branch.bindingId }),
        ...(branch.environmentId === undefined ? {} : { environmentId: branch.environmentId }),
        draftId: branch.draftId,
        queueId: branch.queueId,
        ...(branch.tipMessageId === undefined ? {} : { tipMessageId: branch.tipMessageId }),
        status: branch.status,
        createdAt: branch.createdAt,
        updatedAt: branch.updatedAt,
      }
    }
    case 'turn': {
      const turn = state.turns.find((candidate) => candidate.id === id)
      if (turn === undefined) return undefined
      return {
        id: turn.id,
        conversationId: turn.conversationId,
        branchId: turn.branchId,
        userMessageId: turn.userMessageId,
        runIds: turn.runIds,
        ...(turn.selectedRunId === undefined ? {} : { selectedRunId: turn.selectedRunId }),
        ...(turn.queueEntryId === undefined ? {} : { queueEntryId: turn.queueEntryId }),
        status: turn.status,
        createdAt: turn.createdAt,
        updatedAt: turn.updatedAt,
      }
    }
    case 'run': {
      const run = state.runs.find((candidate) => candidate.id === id)
      if (run === undefined) return undefined
      const outcomeDetail = runOutcomeDetail(run)
      return {
        id: run.id,
        conversationId: run.conversationId,
        branchId: run.branchId,
        turnId: run.turnId,
        operationId: run.operationId,
        status: run.status,
        ...(outcomeDetail === undefined ? {} : { outcomeDetail: safe(outcomeDetail) }),
        inputTokens: run.inputTokens,
        outputTokens: run.outputTokens,
        tokenStatus:
          run.tokensKnown === false
            ? run.inputTokens > 0 || run.outputTokens > 0
              ? 'observed-floor'
              : 'unknown'
            : 'complete',
        capabilities: run.capabilities,
        ...(run.reasoningTokens === undefined ? {} : { reasoningTokens: run.reasoningTokens }),
        ...(run.costUsd === undefined ? {} : { costUsd: run.costUsd }),
        ...(run.estimatedCostUsd === undefined ? {} : { estimatedCostUsd: run.estimatedCostUsd }),
        costStatus:
          run.usdKnown !== false && run.costUsd !== undefined
            ? 'reported'
            : run.costUsd !== undefined
              ? 'observed-floor'
              : run.estimatedCostUsd !== undefined
                ? 'estimated'
                : 'unknown',
        ...(run.promptCache === undefined ? {} : { promptCache: run.promptCache }),
        ...(run.llmCalls === undefined ? {} : { llmCalls: run.llmCalls }),
        ...(run.llmLatencyMs === undefined ? {} : { llmLatencyMs: run.llmLatencyMs }),
        ...(run.model === undefined ? {} : { model: safe(run.model) }),
        ...(run.error === undefined ? {} : { error: safe(run.error) }),
        ...(run.profileSnapshotId === undefined
          ? {}
          : { profileSnapshotId: run.profileSnapshotId }),
        ...(run.connectionId === undefined ? {} : { connectionId: run.connectionId }),
        ...(run.providerSessionId === undefined
          ? {}
          : { providerSessionId: run.providerSessionId }),
        ...(run.harnessSessionId === undefined
          ? {}
          : { harnessSessionId: safe(run.harnessSessionId) }),
        ...(run.environmentId === undefined ? {} : { environmentId: run.environmentId }),
        ...(run.bindingId === undefined ? {} : { bindingId: run.bindingId }),
        ...(run.receiptId === undefined ? {} : { receiptId: run.receiptId }),
        receipt: {
          profileDigest: run.receipt.profileDigest,
          requestDigest: run.receipt.requestDigest,
          capabilitiesDigest: run.receipt.capabilitiesDigest,
          admittedAt: run.receipt.admittedAt,
          ...(run.receipt.provider === undefined ? {} : { provider: safe(run.receipt.provider) }),
          ...(run.receipt.providerSessionId === undefined
            ? {}
            : { providerSessionId: safe(run.receipt.providerSessionId) }),
          ...(run.receipt.environmentId === undefined
            ? {}
            : { environmentId: run.receipt.environmentId }),
          ...(run.receipt.admissionStatus === undefined
            ? {}
            : { admissionStatus: run.receipt.admissionStatus }),
          digest: run.receipt.digest,
          ...(run.receipt.materializationDigest === undefined
            ? {}
            : { materializationDigest: run.receipt.materializationDigest }),
          ...(run.receipt.warnings === undefined
            ? {}
            : { warnings: run.receipt.warnings.map(safe) }),
        },
        ...(run.replayCursor === undefined ? {} : { replayCursor: run.replayCursor }),
        complete: run.complete,
        ...(run.terminalReason === undefined ? {} : { terminalReason: safe(run.terminalReason) }),
        startedAt: run.startedAt,
        updatedAt: run.updatedAt,
        ...(run.terminalAt === undefined ? {} : { terminalAt: run.terminalAt }),
        ...(run.lastCursor === undefined ? {} : { lastCursor: safe(run.lastCursor) }),
        lastProviderSequence: run.lastProviderSequence,
        eventCount: run.eventCount,
        ...(run.contentBytes === undefined ? {} : { contentBytes: run.contentBytes }),
        ...(run.contentTruncated === undefined ? {} : { contentTruncated: run.contentTruncated }),
        ...(run.missingSequence === undefined ? {} : { missingSequence: run.missingSequence }),
        ...(run.activityTruncated === undefined
          ? {}
          : { activityTruncated: run.activityTruncated }),
        ...(run.eventDetailsTruncated === undefined
          ? {}
          : { eventDetailsTruncated: run.eventDetailsTruncated }),
        ...(run.interactionsTruncated === undefined
          ? {}
          : { interactionsTruncated: run.interactionsTruncated }),
        activityCount: run.activity.length,
        eventDetailCount: run.eventDetails.length,
        interactionCount: run.interactions.length,
      }
    }
    case 'analysis': {
      const analysis = state.analyses.find((candidate) => candidate.id === id)
      return analysis === undefined ? undefined : analysisData(analysis)
    }
    case 'environment': {
      const environment = state.environments.find((candidate) => candidate.id === id)
      if (environment === undefined) return undefined
      return {
        ...environmentView(environment),
        workspaceId: environment.workspaceId,
        ...(environment.repository === undefined
          ? {}
          : { repository: safe(environment.repository) }),
        ...(environment.gitRef === undefined ? {} : { gitRef: safe(environment.gitRef) }),
        ...(environment.workingDirectory === undefined
          ? {}
          : { workingDirectory: safe(environment.workingDirectory) }),
        ...(environment.image === undefined ? {} : { image: safe(environment.image) }),
        secretNames: environment.secretNames.map(safe),
      }
    }
    case 'checkpoint': {
      const checkpoint = state.checkpoints.find((candidate) => candidate.id === id)
      if (checkpoint === undefined) return undefined
      return {
        id: checkpoint.id,
        sourceEnvironmentId: checkpoint.sourceEnvironmentId,
        sourceBranchId: checkpoint.sourceBranchId,
        ...(checkpoint.sourceRunId === undefined ? {} : { sourceRunId: checkpoint.sourceRunId }),
        ...(checkpoint.throughMessageId === undefined
          ? {}
          : { throughMessageId: checkpoint.throughMessageId }),
        requestDigest: checkpoint.requestDigest,
        operationId: checkpoint.operationId,
        ...(checkpoint.stateDigest === undefined ? {} : { stateDigest: checkpoint.stateDigest }),
        createdAt: checkpoint.createdAt,
        status: checkpoint.status,
      }
    }
    case 'supervisor': {
      const supervisor = state.supervisors.find((candidate) => candidate.id === id)
      if (supervisor === undefined) return undefined
      return {
        id: supervisor.id,
        runtimeId: supervisor.runtimeId,
        runtimeRoot: supervisor.runtimeRoot,
        ...(supervisor.runDir === undefined ? {} : { runDir: safe(supervisor.runDir) }),
        ...(supervisor.conversationId === undefined
          ? {}
          : { conversationId: supervisor.conversationId }),
        ...(supervisor.remoteEndpointEnv === undefined
          ? {}
          : { remoteEndpointEnv: supervisor.remoteEndpointEnv, controls: 'read-only' }),
        ...(supervisor.discoveryRunId === undefined
          ? {}
          : {
              discoveryRunId: supervisor.discoveryRunId,
              controls: supervisor.remoteControl === true ? 'runtime-control' : 'read-only',
            }),
        ...(supervisor.rootRunId === undefined ? {} : { rootRunId: supervisor.rootRunId }),
        status: supervisor.status,
        ...(supervisor.title === undefined ? {} : { title: safe(supervisor.title) }),
        ...(supervisor.driverModel === undefined
          ? {}
          : { driverModel: safe(supervisor.driverModel) }),
        ...(supervisor.workerModel === undefined
          ? {}
          : { workerModel: safe(supervisor.workerModel) }),
        ...(supervisor.driverUsage === undefined ? {} : { driverUsage: supervisor.driverUsage }),
        ...(supervisor.totalUsage === undefined ? {} : { totalUsage: supervisor.totalUsage }),
        ...(supervisor.workerCount === undefined ? {} : { workerCount: supervisor.workerCount }),
        createdAt: supervisor.createdAt,
        updatedAt: supervisor.updatedAt,
      }
    }
    case 'worker': {
      const worker = state.workers.find((candidate) => candidate.id === id)
      if (worker === undefined) return undefined
      return {
        id: worker.id,
        runtimeId: worker.runtimeId,
        supervisorId: worker.supervisorId,
        ...(worker.parentRuntimeRef === undefined
          ? {}
          : { parentRuntimeRef: safe(worker.parentRuntimeRef) }),
        ...(worker.parentWorkerId === undefined ? {} : { parentWorkerId: worker.parentWorkerId }),
        ...(worker.runId === undefined ? {} : { runId: worker.runId }),
        status: worker.status,
        ...(worker.title === undefined ? {} : { title: safe(worker.title) }),
        ...(worker.runner === undefined ? {} : { runner: safe(worker.runner) }),
        ...(worker.role === undefined ? {} : { role: worker.role }),
        ...(worker.streamStatus === undefined ? {} : { stream: safe(worker.streamStatus) }),
        ...(worker.spendUsd === undefined ? {} : { spendUsd: worker.spendUsd }),
        ...(worker.estimatedSpendUsd === undefined
          ? {}
          : { estimatedSpendUsd: worker.estimatedSpendUsd }),
        ...(worker.inputTokens === undefined ? {} : { inputTokens: worker.inputTokens }),
        ...(worker.outputTokens === undefined ? {} : { outputTokens: worker.outputTokens }),
        ...(worker.latencyMs === undefined ? {} : { latencyMs: worker.latencyMs }),
        ...(worker.usageCompleteness === undefined
          ? {}
          : { usageCompleteness: worker.usageCompleteness }),
        ...(worker.logTail === undefined ? {} : { logTail: safe(worker.logTail) }),
        createdAt: worker.createdAt,
        updatedAt: worker.updatedAt,
      }
    }
  }
}

function statusFor(state: BraidState, type: SemanticNodeType, id: string): string {
  const graph = queryGraph(state).nodes.find((node) => node.type === type && node.id === id)
  return graph?.status ?? 'unknown'
}

function titleFor(state: BraidState, type: SemanticNodeType, id: string): string {
  const graph = queryGraph(state).nodes.find((node) => node.type === type && node.id === id)
  return graph?.title ?? `${type} ${id}`
}

export function queryDetails(
  state: BraidState,
  input: { readonly entityType: string; readonly entityId: string },
): DetailsQueryResult {
  const type = assertNodeType(input.entityType)
  if (!input.entityId) throw new SemanticQueryError('INVALID_ENTITY', 'Entity id must not be empty')
  ensureEntityExists(state, type, input.entityId)
  const data = dataFor(state, type, input.entityId) ?? {
    id: input.entityId,
    type,
  }
  const detailFields = fields(data)
  return {
    entityType: type,
    entityId: input.entityId,
    title: title(titleFor(state, type, input.entityId)),
    status: statusFor(state, type, input.entityId),
    fields: detailFields,
    data,
    edges: graphEdgesForEntity(state, type, input.entityId),
  }
}

export function detailsForRun(
  state: BraidState,
  runId: string | undefined,
): DetailsQueryResult | undefined {
  if (runId === undefined) return undefined
  try {
    return queryDetails(state, { entityType: 'run', entityId: runId })
  } catch (error) {
    if (error instanceof SemanticQueryError && error.code === 'UNKNOWN_ENTITY') return undefined
    throw error
  }
}

export { assertNodeType }
