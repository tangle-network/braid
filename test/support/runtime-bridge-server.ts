import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  type AgentEnvironmentCapabilities,
  type AgentProfile,
  type ContextTransferReceipt,
  ContextTransferReceiptSchema,
  ContextTransferRequestSchema,
  canonicalAgentProfileDigest,
  canonicalCandidateDigest,
  type StreamEvent,
} from '@tangle-network/agent-interface'

const PROFILE_MATERIALIZATION_SCHEMA = 'cli-bridge.profile-materialization.v2'
const USAGE_COST_SCHEMA = 'cli-bridge.usage-cost.v1'

/** One native retained session the Bridge created for a Pi route. */
export interface RuntimeBridgeSession {
  readonly id: string
  readonly model: string
  readonly createRequestDigest: string
  readonly body: Readonly<Record<string, unknown>>
}

export interface RuntimeBridgeRequest {
  readonly authorization?: string
  readonly body: Readonly<Record<string, unknown>>
  readonly rawBody: string
  readonly runId: string
  readonly sessionId?: string
  /** Present when the turn ran inside a native retained session instead of one chat request. */
  readonly session?: RuntimeBridgeSession
}

/** One turn of a native session, as the runner's process sees it. */
export interface RuntimeBridgeNativeTurn {
  readonly runId: string
  readonly sessionId: string
  /** What a question of this run names, so its answer can reach no other run. */
  readonly binding: {
    readonly runId: string
    readonly provider: string
    readonly environmentId: string
    readonly sessionId: string
    readonly executionId: string
  }
  /** Stores one event of the run and sends it to every reader. */
  emit(event: StreamEvent): void
  /** Ends the run: nothing of it works any more. */
  settle(): void
  /** Takes each message the Bridge accepts into the open run, in arrival order. */
  onSteer(take: (message: string) => void): void
}

export interface RuntimeBridgeServerOptions {
  readonly maxOpenNativeSessions?: number
  readonly advertisedModels?: ReadonlyArray<{
    readonly id: string
    readonly backend: string
    /** Sign-in facts the real Bridge reports per route; setup preselects authenticated ones. */
    readonly authentication?: { readonly status: string; readonly authMode?: string }
  }>
  readonly expectedBearer?: string
  /**
   * Answer a non-streaming chat request without a run id as one plain completion, as the real
   * Bridge answers setup's bounded model validation. Off by default: other suites assert that
   * every turn carries run coordinates.
   */
  readonly answerValidation?: boolean
  readonly responseText?: string | ((body: Readonly<Record<string, unknown>>) => string)
  readonly estimatedCostUsd?: number
  readonly usage?: {
    readonly promptTokens: number
    readonly completionTokens: number
    readonly cacheReadInputTokens?: number
    readonly cacheCreationInputTokens?: number
    readonly reasoningTokens?: number
  }
  /** Harness tool calls the turn streams before its text, each followed by its outcome. */
  readonly tools?: readonly RuntimeBridgeTool[]
  readonly holdStreams?: boolean
  /**
   * Backends, besides pi, whose route document proves the native retained contract, as the
   * Bridge reports for a runner it keeps in one process across turns.
   */
  readonly nativeRetainedBackends?: readonly string[]
  /**
   * Plays the runner behind each native session turn. The turn then streams canonical event
   * envelopes, as cli-bridge does for a runner it keeps in one process, instead of chat chunks.
   */
  readonly nativeRunner?: (turn: RuntimeBridgeNativeTurn) => void
  /** Refuse every steer as cli-bridge refuses one the session cannot take now (409). */
  readonly refuseSteers?: boolean
  /**
   * What goes wrong with a steer, always by a dropped connection: the first answer to an operation
   * is lost, every answer is lost, or nothing reaches the Bridge while the run lives.
   */
  readonly steerFault?: 'first-answer' | 'every-answer' | 'never-arrives'
  /**
   * As cli-bridge does: a session a context transfer creates belongs to the API of one process
   * per turn, so the live session API refuses its id (409). Off, a transferred session may run
   * on either API.
   */
  readonly importedSessionsAreOneShot?: boolean
  /**
   * What `GET /v1/sessions/:id/commands` lists for a native session, as cli-bridge reports the
   * runner's own slash commands. Absent, the route answers 501 as for a backend that cannot list.
   */
  readonly runnerCommands?: ReadonlyArray<{
    readonly name: string
    readonly description?: string
    readonly argumentHint?: string
    readonly aliases?: readonly string[]
    readonly source?: string
  }>
  /**
   * What `GET /v1/native-sessions` lists: the sessions the runner started itself in the asked
   * working directory. Absent, the route refuses with 403 as a Bridge that isolates sessions
   * from its user does.
   */
  readonly listedNativeSessions?: ReadonlyArray<{
    readonly id: string
    readonly cwd: string | null
    readonly updated_at: string
    readonly title?: string
  }>
  /** Refuse a new retained session with the Bridge's HTTP error envelope. */
  readonly sessionCreateRefusal?: {
    readonly provider_dispatch?: string
    readonly fix?: string
    readonly status: number
    readonly type: string
    readonly message: string
  }
  /** Interaction kinds every route document advertises; the default is permission alone. */
  readonly interactionKinds?: ReadonlyArray<
    NonNullable<AgentEnvironmentCapabilities['interactions']>['kinds'][number]
  >
  readonly statusFailureStatus?: number
  /** Never answer a run status read, as a provider whose control plane hangs; close ends them. */
  readonly holdStatus?: boolean
  readonly statusRunId?: string
  /** Answer a run event replay with this HTTP status, as a provider past its retained window. */
  readonly replayFailureStatus?: number
  /** Holds the second half of an ended run's replay until its caller has observed the first. */
  readonly holdReplayTail?: (lastWrittenFrameId: number) => Promise<void>
  /**
   * Hold each read of an ended run's events from the first one this long before answering, as a
   * Bridge does while it replays a long run's whole store for the provider's result read.
   */
  readonly resultReadDelayMs?: number
  readonly cancellation?: {
    /**
     * `unproven`: as cli-bridge does when it cannot prove the cancelled runner gone, the run ends
     * `unknown` and so does the acknowledgement.
     */
    readonly mode?: 'acknowledged' | 'rejected' | 'unproven'
    readonly delayMs?: number
    readonly effect?: 'cancel_requested' | 'cancelled'
  }
}

/** One tool the harness ran itself, as cli-bridge reports it beside `tool_calls`. */
export interface RuntimeBridgeTool {
  readonly id: string
  readonly name: string
  readonly input: Readonly<Record<string, unknown>>
  readonly outcome:
    | { readonly status: 'completed'; readonly output: string }
    | { readonly status: 'error'; readonly error: string }
}

export interface RuntimeBridgeCancellationRequest {
  readonly runId: string
  readonly waitMs: number
}

/** One `POST /v1/sessions/:id/steer` body, as cli-bridge `sessions/retained/http.ts` reads it. */
export interface RuntimeBridgeSteerRequest {
  readonly sessionId: string
  readonly operationId: string
  readonly message: string
  readonly run: Readonly<Record<string, unknown>>
}

export interface RuntimeBridgeReplayRequest {
  readonly runId: string
  readonly afterSequence: number
}

export interface RuntimeBridgeServer {
  readonly endpoint: string
  readonly requests: RuntimeBridgeRequest[]
  readonly sessions: RuntimeBridgeSession[]
  readonly closedSessions: string[]
  readonly cancellations: RuntimeBridgeCancellationRequest[]
  readonly replays: RuntimeBridgeReplayRequest[]
  /** Steers the Bridge accepted, in arrival order; a replayed operation is recorded once. */
  readonly steers: RuntimeBridgeSteerRequest[]
  /** Session ids refused a native session because their earlier turns ran one process per turn. */
  readonly identityConflicts: string[]
  /** The operation id of each context transfer the Bridge admitted, in arrival order. */
  readonly contextTransfers: string[]
  /** Each read of the runner's own session list, as the query asked it. */
  readonly sessionLists: Array<{
    readonly model: string | null
    readonly cwd: string | null
    readonly limit: string | null
  }>
  complete(runId?: string): void
  /** Streams one more content frame mid-turn, before the held terminal frame. */
  progress(text: string, runId?: string): void
  /** Ends the turn with the Bridge's error frame instead of its terminal frame, as a failed run. */
  fail(error: { readonly type: string; readonly message: string }, runId?: string): void
  /** Stores one more content frame mid-turn without sending it: only a replay delivers it. */
  stash(text: string, runId?: string): void
  /** Drops every live reader's connection without the end-of-stream marker. */
  dropReaders(runId?: string): void
  /** Answers the next `count` run status reads only after `delayMs`. */
  slowStatusReads(count: number, delayMs: number): void
  close(): Promise<void>
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks).toString('utf8')
}

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

function expectedAppliedReasoning(
  harness: string,
  requested: AgentProfile['model'] extends { readonly reasoningEffort?: infer T }
    ? T | null
    : string | null,
): string | null {
  if (requested === null || requested === undefined) return null
  switch (harness) {
    case 'pi':
      return requested === 'none' ? 'off' : requested === 'ultracode' ? 'xhigh' : requested
    case 'claude-code':
      return requested === 'none' || requested === 'minimal'
        ? 'low'
        : requested === 'ultracode'
          ? 'max'
          : requested
    case 'codex':
      return requested === 'none'
        ? 'minimal'
        : requested === 'xhigh' || requested === 'ultracode'
          ? 'high'
          : requested
    case 'kimi-code':
      if (requested === 'medium') return null
      return requested === 'none' || requested === 'minimal' || requested === 'low'
        ? '--no-thinking'
        : '--thinking'
    case 'gemini':
      return null
    default:
      return requested
  }
}

function profileMaterialization(body: Readonly<Record<string, unknown>>) {
  const profile = body.agent_profile as AgentProfile | undefined
  const harness = profile?.harness
  const model = body.model
  if (profile === undefined || typeof harness !== 'string' || typeof model !== 'string') {
    throw new TypeError('Runtime Bridge fixture requires an exact profile and model')
  }
  const requested = profile.model?.reasoningEffort ?? null
  const files = (profile.resources?.files ?? []).map((file) => ({
    path: file.path,
    mode: 0o600,
  }))
  return {
    schema: PROFILE_MATERIALIZATION_SCHEMA,
    effectiveProfileDigest: canonicalAgentProfileDigest(profile),
    harness,
    provider: profile.model?.provider ?? null,
    model,
    reasoningEffort: {
      requested,
      applied: expectedAppliedReasoning(harness, requested),
    },
    workspacePlanDigest: sha256(JSON.stringify({ cwd: body.cwd ?? null, files })),
    files,
    unsupported: [],
  }
}

/**
 * Capability document the Bridge publishes for its native Pi route.
 *
 * Mirrors `PI_NATIVE_CAPABILITIES` in cli-bridge `src/backends/pi-native-start.ts`.
 * The cli-bridge provider intersects this document with its own adapter document,
 * so native continuation and permission interactions exist only on this route.
 */
const PI_NATIVE_CAPABILITIES: AgentEnvironmentCapabilities = {
  profile: {
    namedProfiles: false,
    systemPrompt: { replace: true, append: true },
    instructions: true,
    tools: true,
    permissions: true,
    mcp: true,
    subagents: true,
    resources: {
      files: false,
      instructions: true,
      tools: false,
      skills: true,
      agents: true,
      commands: true,
    },
    hooks: false,
    modes: true,
    runtimeUpdate: false,
    validation: true,
    extensions: ['pi'],
  },
  streaming: { live: true, replay: true, detach: true, turnIdempotency: true },
  retainedControl: {
    exactRunIdentity: true,
    resultIdentity: true,
    eventIdentity: true,
    cancellationIdempotency: true,
  },
  contextTransfer: { freshSession: true, requestIdempotency: true, lookup: true, attach: true },
  nativeContinuation: {
    atomicBoundary: true,
    requestIdempotency: true,
    admissionControl: true,
  },
  sessions: { continue: true, list: true, messages: true },
  interactions: {
    kinds: ['permission'],
    answerFieldTypes: ['select'],
    responseScopes: ['interaction'],
    secretAnswers: false,
    concurrentRequests: false,
    replay: true,
    responseIdempotency: true,
  },
  workspace: { read: true, write: true, exec: true, git: true, upload: false, download: false },
  branching: { checkpoint: false, fork: false },
  placement: true,
  usage: true,
  confidential: false,
}

/**
 * Capability document the Bridge publishes for a ready non-native route.
 *
 * Mirrors `genericCliBridgeCapabilities` in cli-bridge `src/sessions/retained/capabilities.ts`:
 * durable one-shot runs with exact identity, replay, detach, and cancellation, and no native
 * continuation or native interactions.
 */
const GENERIC_CAPABILITIES: AgentEnvironmentCapabilities = {
  profile: {
    namedProfiles: false,
    systemPrompt: { replace: true, append: true },
    instructions: true,
    tools: true,
    permissions: true,
    mcp: true,
    subagents: true,
    resources: {
      files: true,
      instructions: true,
      tools: true,
      skills: true,
      agents: true,
      commands: true,
    },
    hooks: false,
    modes: true,
    runtimeUpdate: false,
    validation: true,
  },
  streaming: { live: true, replay: true, detach: true, turnIdempotency: true },
  sessions: { continue: true, list: false, messages: false },
  retainedControl: {
    exactRunIdentity: true,
    resultIdentity: true,
    eventIdentity: true,
    cancellationIdempotency: true,
  },
  contextTransfer: { freshSession: true, requestIdempotency: true, lookup: true, attach: true },
  workspace: {
    read: false,
    write: false,
    exec: false,
    git: false,
    upload: false,
    download: false,
  },
  branching: { checkpoint: false, fork: false },
  placement: true,
  usage: true,
  confidential: false,
  observation: {
    identity: true,
    lifecycle: true,
    endpoint: true,
    placement: true,
    resources: false,
    resourceUse: false,
    modelUsage: true,
    computeBilling: false,
    accountUsage: false,
  },
}

/**
 * Capability document the Bridge publishes for its Grok route: one ACP backend over Grok's agent-host,
 * reached as `grok/<model>` or `cursor/<model>`.
 *
 * Mirrors `acpNativeCapabilities` in cli-bridge `src/backends/acp.ts` with Grok's session controls
 * (`_meta.systemPromptOverride` and `_meta.rules`): the profile reaches the agent as its prompt, model
 * and effort only, and turns continue in the agent's own retained session.
 */
const GROK_ACP_CAPABILITIES: AgentEnvironmentCapabilities = {
  ...GENERIC_CAPABILITIES,
  profile: {
    ...GENERIC_CAPABILITIES.profile,
    systemPrompt: { replace: true, append: true },
    instructions: true,
    tools: false,
    permissions: false,
    subagents: false,
    resources: {
      files: false,
      instructions: false,
      tools: false,
      skills: false,
      agents: false,
      commands: false,
    },
    modes: false,
  },
  sessions: { continue: true, list: true, messages: true },
  nativeContinuation: {
    atomicBoundary: true,
    requestIdempotency: true,
    admissionControl: true,
  },
  interactions: {
    kinds: ['permission'],
    answerFieldTypes: ['select'],
    responseScopes: ['interaction'],
    secretAnswers: false,
    concurrentRequests: false,
    replay: true,
    responseIdempotency: true,
  },
  workspace: { read: true, write: true, exec: true, git: true, upload: false, download: false },
}

function backendCapabilities(
  backend: string,
  nativeRetainedBackends: readonly string[] = [],
): AgentEnvironmentCapabilities {
  if (backend === 'pi' || nativeRetainedBackends.includes(backend)) return PI_NATIVE_CAPABILITIES
  return backend === 'grok' || backend === 'cursor' ? GROK_ACP_CAPABILITIES : GENERIC_CAPABILITIES
}

/** The document the Bridge would publish for one model route, for stubbed fetches. */
export function bridgeCapabilityDocument(model: string): AgentEnvironmentCapabilities {
  return backendCapabilities(bridgeBackendForModel(model))
}

function bridgeBackendForModel(model: string): string {
  return model.split('/', 1)[0] ?? model
}

/** Select the Bridge route document exactly as the server resolves a backend by model. */
function capabilityDocument(
  model: string,
  advertisedModels: RuntimeBridgeServerOptions['advertisedModels'],
  nativeRetainedBackends?: readonly string[],
): AgentEnvironmentCapabilities | undefined {
  const backend = bridgeBackendForModel(model)
  if (advertisedModels !== undefined) {
    const advertised = advertisedModels.some(
      (entry) => entry.id === model || entry.backend === backend,
    )
    if (!advertised) return undefined
  }
  return backendCapabilities(backend, nativeRetainedBackends)
}

interface RuntimeResponseFrame {
  readonly id: number
  readonly wire: string
}

function runtimeResponseFrames(
  body: Readonly<Record<string, unknown>>,
  responseText: string,
  estimatedCostUsd?: number,
  usage?: RuntimeBridgeServerOptions['usage'],
  tools?: RuntimeBridgeServerOptions['tools'],
): readonly RuntimeResponseFrame[] {
  const terminal = {
    choices: [{ delta: {}, finish_reason: 'stop' }],
    usage: {
      model_requests: 1,
      prompt_tokens: usage?.promptTokens ?? 2,
      completion_tokens: usage?.completionTokens ?? 3,
      ...(usage?.cacheReadInputTokens === undefined
        ? {}
        : { cache_read_input_tokens: usage.cacheReadInputTokens }),
      ...(usage?.cacheCreationInputTokens === undefined
        ? {}
        : { cache_creation_input_tokens: usage.cacheCreationInputTokens }),
      ...(usage?.reasoningTokens === undefined ? {} : { reasoning_tokens: usage.reasoningTokens }),
      cost_known: false,
      ...(estimatedCostUsd === undefined
        ? {}
        : { estimated_cost: estimatedCostUsd, cost_provenance: 'catalog-estimate' }),
    },
    profile_materialization: profileMaterialization(body),
  }
  const toolFrames = (tools ?? []).flatMap((tool, index) => [
    choiceFrame(2 * index + 1, {
      tool_calls: [
        {
          index: 0,
          id: tool.id,
          type: 'function',
          function: { name: tool.name, arguments: JSON.stringify(tool.input) },
        },
      ],
    }),
    choiceFrame(2 * index + 2, {
      tool_results: [{ id: tool.id, name: tool.name, ...tool.outcome }],
    }),
  ])
  const next = toolFrames.length + 1
  return [
    ...toolFrames,
    contentFrame(next, responseText),
    { id: next + 1, wire: `id: ${next + 1}\ndata: ${JSON.stringify(terminal)}\n\n` },
  ]
}

/** One chunk as cli-bridge `src/streaming/sse.ts` writes a delta: OpenAI choices plus its extensions. */
function choiceFrame(id: number, delta: Readonly<Record<string, unknown>>): RuntimeResponseFrame {
  return {
    id,
    wire: `id: ${id}\ndata: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\n`,
  }
}

function contentFrame(id: number, text: string): RuntimeResponseFrame {
  return {
    id,
    wire: `id: ${id}\ndata: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}\n\n`,
  }
}

/** One event as cli-bridge `src/routes/runs.ts` writes it for a native session's run. */
function canonicalFrame(runId: string, id: number, event: StreamEvent): RuntimeResponseFrame {
  const envelope = {
    runId,
    eventId: `${runId}:event:${id}`,
    sequence: id,
    receivedAt: new Date().toISOString(),
    event,
  }
  return { id, wire: `event: ${event.type}\nid: ${id}\ndata: ${JSON.stringify(envelope)}\n\n` }
}

function runtimeResponseStream(frames: readonly RuntimeResponseFrame[]): string {
  return `${frames.map((frame) => frame.wire).join('')}data: [DONE]\n\n`
}

function runtimeResponseResult(
  body: Readonly<Record<string, unknown>>,
  text: string,
  estimatedCostUsd?: number,
  usage?: RuntimeBridgeServerOptions['usage'],
): Readonly<Record<string, unknown>> {
  const promptTokens = usage?.promptTokens ?? 2
  const completionTokens = usage?.completionTokens ?? 3
  return {
    choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: {
      model_requests: 1,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      ...(usage?.cacheReadInputTokens === undefined
        ? {}
        : { cache_read_input_tokens: usage.cacheReadInputTokens }),
      ...(usage?.cacheCreationInputTokens === undefined
        ? {}
        : { cache_creation_input_tokens: usage.cacheCreationInputTokens }),
      ...(usage?.reasoningTokens === undefined ? {} : { reasoning_tokens: usage.reasoningTokens }),
      ...(estimatedCostUsd === undefined ? {} : { cost: estimatedCostUsd }),
    },
    profile_materialization: profileMaterialization(body),
  }
}

function responseText(
  configured: RuntimeBridgeServerOptions['responseText'],
  body: Readonly<Record<string, unknown>>,
): string {
  if (typeof configured === 'function') return configured(body)
  return configured ?? 'production response'
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
}

export async function startRuntimeBridgeServer(
  options: RuntimeBridgeServerOptions = {},
): Promise<RuntimeBridgeServer> {
  const requests: RuntimeBridgeRequest[] = []
  const sessions: RuntimeBridgeSession[] = []
  const closedSessions: string[] = []
  const sessionLists: RuntimeBridgeServer['sessionLists'] = []
  const cancellations: RuntimeBridgeCancellationRequest[] = []
  const replays: RuntimeBridgeReplayRequest[] = []
  const steers: RuntimeBridgeSteerRequest[] = []
  const identityConflicts: string[] = []
  const admittedContextTransfers: string[] = []
  // cli-bridge binds a session id to the API that first used it (`sessions/store.ts`).
  const oneShotSessionIds = new Set<string>()
  const steerOperations = new Map<string, { readonly digest: string; readonly status: number }>()
  const heldStatusReads = new Set<ServerResponse>()
  interface RunCoordinates {
    readonly provider: string
    readonly environmentId: string
    readonly sessionId: string
    readonly executionId: string
  }
  interface RetainedFixtureRun extends RunCoordinates {
    readonly id: string
    readonly digest: string
    readonly body: Readonly<Record<string, unknown>>
    readonly frames: RuntimeResponseFrame[]
    readonly pendingFrames: RuntimeResponseFrame[]
    readonly readers: Set<ServerResponse>
    /** Present when the run streams canonical envelopes, which end without a marker. */
    readonly canonical?: { take?: (message: string) => void }
    status: 'running' | 'done' | 'cancelled' | 'error' | 'unknown'
    terminal: boolean
  }
  const runs = new Map<string, RetainedFixtureRun>()
  const nativeSessions = new Map<string, RuntimeBridgeSession>()
  const contextTransfers = new Map<string, ContextTransferReceipt>()

  /** Exact run coordinates travel on every run response, as cli-bridge 0.9 requires. */
  const coordinateHeaders = (run: RetainedFixtureRun) => ({
    'x-run-id': run.id,
    'x-run-request-digest': run.digest,
    'x-run-provider': run.provider,
    'x-run-environment-id': run.environmentId,
    'x-run-session-id': run.sessionId,
    'x-run-execution-id': run.executionId,
  })

  const runHeaders = (run: RetainedFixtureRun) => ({
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    ...coordinateHeaders(run),
  })

  const runView = (run: RetainedFixtureRun, id = run.id) => ({
    id,
    requestDigest: run.digest,
    provider: run.provider,
    environmentId: run.environmentId,
    sessionId: run.sessionId,
    executionId: run.executionId,
    status: run.status,
    terminal: run.terminal,
  })

  const sessionView = (session: RuntimeBridgeSession) => {
    const lastRun = Array.from(runs.values())
      .filter((run) => run.sessionId === session.id)
      .at(-1)
    const activeRun = Array.from(runs.values()).find(
      (run) => run.sessionId === session.id && !run.terminal,
    )
    return {
      id: session.id,
      object: 'session',
      create_request_digest: session.createRequestDigest,
      backend: bridgeBackendForModel(session.model),
      model: session.model,
      status: closedSessions.includes(session.id)
        ? 'closed'
        : activeRun === undefined
          ? 'idle'
          : 'running',
      run_id: lastRun?.id ?? null,
      context_boundary: null,
    }
  }

  const writeJson = (response: ServerResponse, status: number, value: unknown): void => {
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(value))
  }

  const coordinatesFromBody = (
    body: Readonly<Record<string, unknown>>,
    sessionId: unknown,
  ): RunCoordinates | undefined => {
    const provider = body.provider
    const environmentId = body.environment_id
    const executionId = body.execution_id
    if (
      typeof provider !== 'string' ||
      typeof environmentId !== 'string' ||
      typeof sessionId !== 'string' ||
      typeof executionId !== 'string'
    ) {
      return undefined
    }
    return { provider, environmentId, sessionId, executionId }
  }

  const attachReader = async (
    run: RetainedFixtureRun,
    response: ServerResponse,
    afterSequence = 0,
  ): Promise<void> => {
    response.writeHead(200, runHeaders(run))
    for (const frame of run.frames) {
      if (frame.id <= afterSequence) continue
      response.write(frame.wire)
      if (
        options.holdReplayTail &&
        afterSequence > 0 &&
        run.terminal &&
        // A composite cursor replays its source frame. Hold after at least one newer frame,
        // even when the caller configures a very short backlog.
        frame.id === Math.max(afterSequence + 2, Math.ceil(run.frames.length / 2))
      ) {
        await options.holdReplayTail(frame.id)
        if (response.destroyed) return
      }
    }
    if (run.terminal) {
      response.end(endOfStream(run))
      return
    }
    run.readers.add(response)
    response.once('close', () => run.readers.delete(response))
  }

  const endOfStream = (run: RetainedFixtureRun): string =>
    run.canonical === undefined ? 'data: [DONE]\n\n' : ''

  const finishReaders = (run: RetainedFixtureRun): void => {
    for (const reader of run.readers) reader.end(endOfStream(run))
    run.readers.clear()
  }

  const emitCanonical = (run: RetainedFixtureRun, event: StreamEvent): void => {
    if (run.terminal) return
    const frame = canonicalFrame(run.id, run.frames.length + 1, event)
    run.frames.push(frame)
    for (const reader of run.readers) reader.write(frame.wire)
  }

  const nativeTurnOf = (run: RetainedFixtureRun): RuntimeBridgeNativeTurn => ({
    runId: run.id,
    sessionId: run.sessionId,
    binding: {
      runId: run.id,
      provider: run.provider,
      environmentId: run.environmentId,
      sessionId: run.sessionId,
      executionId: run.executionId,
    },
    emit: (event) => emitCanonical(run, event),
    settle: () => completeRun(run),
    onSteer: (take) => {
      if (run.canonical !== undefined) run.canonical.take = take
    },
  })

  const completeRun = (run: RetainedFixtureRun): void => {
    if (run.terminal) return
    if (run.canonical !== undefined) emitCanonical(run, { type: 'status', status: 'completed' })
    const terminalFrames = run.pendingFrames.splice(0)
    run.frames.push(...terminalFrames)
    run.status = 'done'
    run.terminal = true
    for (const reader of run.readers) {
      for (const frame of terminalFrames) reader.write(frame.wire)
    }
    finishReaders(run)
  }

  const failRun = (
    run: RetainedFixtureRun,
    error: { readonly type: string; readonly message: string },
  ): void => {
    if (run.terminal) return
    run.pendingFrames.splice(0)
    const id = run.frames.length + 1
    // As cli-bridge `src/streaming/sse.ts` writes a failed turn: the error object, then [DONE].
    const frame = { id, wire: `id: ${id}\ndata: ${JSON.stringify({ error })}\n\n` }
    run.frames.push(frame)
    run.status = 'error'
    run.terminal = true
    for (const reader of run.readers) reader.write(frame.wire)
    finishReaders(run)
  }

  const progressRun = (run: RetainedFixtureRun, text: string, deliver = true): void => {
    if (run.terminal) return
    const frame = contentFrame(run.frames.length + 1, text)
    run.frames.push(frame)
    const held = run.pendingFrames.splice(0).map((pending, index) => {
      const id = frame.id + 1 + index
      return { id, wire: pending.wire.replace(/^id: \d+/u, `id: ${id}`) }
    })
    run.pendingFrames.push(...held)
    if (deliver) for (const reader of run.readers) reader.write(frame.wire)
  }

  // Close answers a delayed read at once, so no held connection keeps the server open.
  const delayedReads = new Map<ReturnType<typeof setTimeout>, () => void>()
  const later = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        delayedReads.delete(timer)
        resolve()
      }, ms)
      delayedReads.set(timer, resolve)
    })
  let slowStatus = { count: 0, delayMs: 0 }

  const server = createServer(async (request, response) => {
    const authorization = request.headers.authorization
    if (
      options.expectedBearer !== undefined &&
      authorization !== `Bearer ${options.expectedBearer}`
    ) {
      response.writeHead(401, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { type: 'unauthorized' } }))
      return
    }

    const url = new URL(request.url ?? '/', 'http://runtime-bridge.test')
    const path = url.pathname
    if (request.method === 'GET' && path === '/') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(
        JSON.stringify({
          capabilities: {
            profileMaterialization: PROFILE_MATERIALIZATION_SCHEMA,
            usageCostProvenance: USAGE_COST_SCHEMA,
          },
        }),
      )
      return
    }
    if (request.method === 'GET' && path === '/health') {
      const backends = (options.advertisedModels ?? []).map(({ backend }) => ({
        name: backend,
        state: 'ready',
      }))
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ status: 'ok', backends }))
      return
    }
    if (request.method === 'GET' && path === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: options.advertisedModels ?? [] }))
      return
    }
    if (request.method === 'GET' && path === '/v1/capabilities') {
      if (
        options.maxOpenNativeSessions !== undefined &&
        nativeSessions.size - closedSessions.length >= options.maxOpenNativeSessions
      ) {
        writeJson(response, 503, {
          error: { type: 'backend_not_ready', message: 'native session capacity is exhausted' },
        })
        return
      }
      const model = url.searchParams.get('model')
      if (model === null || model.length === 0) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            error: { message: 'model query parameter is required', type: 'invalid_request_error' },
          }),
        )
        return
      }
      const document = capabilityDocument(
        model,
        options.advertisedModels,
        options.nativeRetainedBackends,
      )
      if (document === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(
          JSON.stringify({
            error: {
              message: `no backend matches model ${JSON.stringify(model)}`,
              type: 'not_found_error',
            },
          }),
        )
        return
      }
      const advertised =
        options.interactionKinds === undefined || document.interactions === undefined
          ? document
          : {
              ...document,
              interactions: { ...document.interactions, kinds: [...options.interactionKinds] },
            }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(advertised))
      return
    }
    if (request.method === 'POST' && path === '/v1/context-transfers') {
      const parsed = ContextTransferRequestSchema.safeParse(JSON.parse(await readBody(request)))
      if (!parsed.success) {
        writeJson(response, 400, { error: { type: 'invalid_request_error' } })
        return
      }
      const transfer = parsed.data
      const existing = contextTransfers.get(transfer.operationId)
      if (existing !== undefined) {
        writeJson(
          response,
          200,
          ContextTransferReceiptSchema.parse({ ...existing, status: 'replayed' }),
        )
        return
      }
      const admittedAt = new Date(
        Math.max(Date.now(), Date.parse(transfer.acceptance.acceptedAt)),
      ).toISOString()
      const receipt = ContextTransferReceiptSchema.parse({
        status: 'accepted',
        operationId: transfer.operationId,
        requestDigest: transfer.requestDigest,
        planDigest: transfer.plan.digest,
        contextDigest: transfer.plan.context.digest,
        source: transfer.plan.source.source,
        destination: transfer.plan.destination,
        provider: transfer.plan.destination.provider,
        environmentId: transfer.plan.destination.environmentId ?? 'environment-context-destination',
        sessionId: transfer.plan.destination.sessionId,
        runId: transfer.plan.destination.runId,
        executionId: transfer.plan.destination.executionId,
        sessionCreatedForOperationId: transfer.operationId,
        sessionCreatedAt: admittedAt,
        transferredMessageIds: transfer.plan.messages
          .filter((message) => message.action === 'include')
          .map((message) => message.messageId),
        omittedMessageIds: transfer.plan.messages
          .filter((message) => message.action === 'omit')
          .map((message) => message.messageId),
        admittedAt,
      })
      contextTransfers.set(transfer.operationId, receipt)
      admittedContextTransfers.push(transfer.operationId)
      if (options.importedSessionsAreOneShot === true)
        oneShotSessionIds.add(transfer.plan.destination.sessionId)
      writeJson(response, 200, receipt)
      return
    }
    const contextTransferMatch = /^\/v1\/context-transfers\/([^/]+)$/u.exec(path)
    if (request.method === 'GET' && contextTransferMatch !== null) {
      const receipt = contextTransfers.get(decodeURIComponent(contextTransferMatch[1] ?? ''))
      if (
        receipt === undefined ||
        url.searchParams.get('request_digest') !== receipt.requestDigest
      ) {
        writeJson(response, 404, { error: { type: 'not_found_error' } })
        return
      }
      writeJson(
        response,
        200,
        ContextTransferReceiptSchema.parse({ ...receipt, status: 'replayed' }),
      )
      return
    }
    const contextEnvironmentMatch = /^\/v1\/context-transfer-environments\/([^/]+)$/u.exec(path)
    if (request.method === 'GET' && contextEnvironmentMatch !== null) {
      const environmentId = decodeURIComponent(contextEnvironmentMatch[1] ?? '')
      const receipt = Array.from(contextTransfers.values()).find(
        (candidate) => candidate.environmentId === environmentId,
      )
      if (receipt === undefined) {
        writeJson(response, 404, { error: { type: 'not_found_error' } })
        return
      }
      writeJson(
        response,
        200,
        ContextTransferReceiptSchema.parse({ ...receipt, status: 'replayed' }),
      )
      return
    }
    const eventsMatch = /^\/v1\/runs\/([^/]+)\/events$/u.exec(path)
    if (request.method === 'GET' && eventsMatch !== null) {
      const runId = decodeURIComponent(eventsMatch[1] ?? '')
      const run = runs.get(runId)
      if (run === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { type: 'run_not_found' } }))
        return
      }
      const cursor = request.headers['last-event-id']
      const afterSequence = cursor === undefined ? 0 : Number(cursor)
      if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { type: 'invalid_event_cursor' } }))
        return
      }
      replays.push({ runId, afterSequence })
      if (options.resultReadDelayMs !== undefined && run.terminal && afterSequence === 0) {
        await later(options.resultReadDelayMs)
        if (response.destroyed) return
      }
      if (options.replayFailureStatus !== undefined) {
        response.writeHead(options.replayFailureStatus, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { type: 'replay_unavailable' } }))
        return
      }
      await attachReader(run, response, afterSequence)
      return
    }
    const statusMatch = /^\/v1\/runs\/([^/]+)$/u.exec(path)
    if (request.method === 'GET' && statusMatch !== null) {
      const runId = decodeURIComponent(statusMatch[1] ?? '')
      const run = runs.get(runId)
      if (run === undefined) {
        response.writeHead(404, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { type: 'run_not_found' } }))
        return
      }
      if (options.holdStatus === true) {
        heldStatusReads.add(response)
        response.once('close', () => heldStatusReads.delete(response))
        return
      }
      if (slowStatus.count > 0) {
        slowStatus = { ...slowStatus, count: slowStatus.count - 1 }
        await later(slowStatus.delayMs)
        if (response.destroyed) return
      }
      if (options.statusFailureStatus !== undefined) {
        response.writeHead(options.statusFailureStatus, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { type: 'status_unavailable' } }))
        return
      }
      writeJson(response, 200, runView(run, options.statusRunId ?? run.id))
      return
    }
    const cancelMatch = /^\/v1\/runs\/([^/]+)\/cancel$/u.exec(path)
    if (request.method === 'POST' && cancelMatch !== null) {
      const runId = decodeURIComponent(cancelMatch[1] ?? '')
      const waitMs = Number(
        new URL(request.url ?? '/', 'http://runtime-bridge.test').searchParams.get('wait_ms') ??
          '0',
      )
      cancellations.push({ runId, waitMs: Number.isFinite(waitMs) ? waitMs : 0 })
      const rawCancellation = await readBody(request)
      const exactCancellation = rawCancellation.length === 0 ? {} : JSON.parse(rawCancellation)
      const configuredDelay = options.cancellation?.delayMs ?? 0
      if (configuredDelay > 0) await new Promise((resolve) => setTimeout(resolve, configuredDelay))
      const run = runs.get(runId)
      const requestDigest = run?.digest ?? sha256('missing-run')
      const unproven = options.cancellation?.mode === 'unproven'
      if (unproven && run !== undefined) {
        run.status = 'unknown'
        run.terminal = true
        finishReaders(run)
      }
      if (unproven || options.cancellation?.mode === 'rejected') {
        response.writeHead(unproven ? 200 : 409, { 'content-type': 'application/json' })
        if (
          exactCancellation !== null &&
          typeof exactCancellation === 'object' &&
          'operationId' in exactCancellation &&
          'requestDigest' in exactCancellation &&
          'run' in exactCancellation
        ) {
          response.end(
            JSON.stringify({
              operationId: exactCancellation.operationId,
              requestDigest: exactCancellation.requestDigest,
              run: exactCancellation.run,
              status: 'unknown',
              effect: 'unknown',
              message: 'fixture cancellation rejected',
              retryable: false,
            }),
          )
        } else {
          response.end(JSON.stringify({ error: { type: 'cancel_rejected' } }))
        }
        return
      }
      const cancellationEffect =
        run === undefined ? 'not_live' : (options.cancellation?.effect ?? 'cancelled')
      if (run !== undefined && cancellationEffect === 'cancelled') {
        run.status = 'cancelled'
        run.terminal = true
        finishReaders(run)
      }
      response.writeHead(200, {
        'content-type': 'application/json',
        ...(run === undefined
          ? { 'x-run-id': runId, 'x-run-request-digest': requestDigest }
          : coordinateHeaders(run)),
      })
      if (
        exactCancellation !== null &&
        typeof exactCancellation === 'object' &&
        'operationId' in exactCancellation &&
        'requestDigest' in exactCancellation &&
        'run' in exactCancellation
      ) {
        response.end(
          JSON.stringify({
            operationId: exactCancellation.operationId,
            requestDigest: exactCancellation.requestDigest,
            run: exactCancellation.run,
            status: 'accepted',
            effect: cancellationEffect,
          }),
        )
      } else {
        response.end(
          JSON.stringify({
            cancelled: run !== undefined,
            cancel_requested: true,
            terminal: cancellationEffect !== 'cancel_requested',
            run: {
              id: runId,
              requestDigest,
              status: cancellationEffect === 'cancel_requested' ? 'running' : 'cancelled',
              terminal: cancellationEffect !== 'cancel_requested',
            },
          }),
        )
      }
      return
    }
    if (request.method === 'POST' && path === '/v1/sessions') {
      const rawBody = await readBody(request)
      const body = JSON.parse(rawBody) as Record<string, unknown>
      const id = body.id
      const model = body.model
      if (typeof id !== 'string' || id.length === 0 || typeof model !== 'string') {
        writeJson(response, 400, {
          error: { message: 'session id and model are required', type: 'invalid_request_error' },
        })
        return
      }
      if (nativeSessions.has(id)) {
        writeJson(response, 409, {
          error: { message: `session ${JSON.stringify(id)} exists`, type: 'conflict_error' },
        })
        return
      }
      if (oneShotSessionIds.has(id)) {
        identityConflicts.push(id)
        writeJson(response, 409, {
          error: {
            message: `session id ${JSON.stringify(id)} is already owned by the legacy session API`,
            type: 'session_identity_conflict',
          },
        })
        return
      }
      if (
        capabilityDocument(model, options.advertisedModels, options.nativeRetainedBackends) ===
        undefined
      ) {
        writeJson(response, 404, {
          error: {
            message: `no backend matches model ${JSON.stringify(model)}`,
            type: 'not_found_error',
          },
        })
        return
      }
      if (options.sessionCreateRefusal !== undefined) {
        const { status, ...error } = options.sessionCreateRefusal
        writeJson(response, status, { error })
        return
      }
      const session: RuntimeBridgeSession = {
        id,
        model,
        createRequestDigest: canonicalCandidateDigest(body),
        body,
      }
      nativeSessions.set(id, session)
      sessions.push(session)
      writeJson(response, 201, sessionView(session))
      return
    }
    const sessionMatch = /^\/v1\/sessions\/([^/]+)$/u.exec(path)
    if (request.method === 'GET' && sessionMatch !== null) {
      const session = nativeSessions.get(decodeURIComponent(sessionMatch[1] ?? ''))
      if (session === undefined) {
        writeJson(response, 404, { error: { type: 'not_found_error' } })
        return
      }
      writeJson(response, 200, sessionView(session))
      return
    }
    if (request.method === 'GET' && path === '/v1/native-sessions') {
      sessionLists.push({
        model: url.searchParams.get('model'),
        cwd: url.searchParams.get('cwd'),
        limit: url.searchParams.get('limit'),
      })
      if (options.listedNativeSessions === undefined) {
        writeJson(response, 403, {
          error: {
            type: 'capability_denied',
            message: 'listing the sessions a runner started needs host_configuration "user"',
          },
        })
        return
      }
      writeJson(response, 200, { object: 'list', data: options.listedNativeSessions })
      return
    }
    const commandsMatch = /^\/v1\/sessions\/([^/]+)\/commands$/u.exec(path)
    if (request.method === 'GET' && commandsMatch !== null) {
      const session = nativeSessions.get(decodeURIComponent(commandsMatch[1] ?? ''))
      if (session === undefined) {
        writeJson(response, 404, { error: { type: 'not_found_error' } })
        return
      }
      if (closedSessions.includes(session.id)) {
        writeJson(response, 409, { error: { type: 'session_closed' } })
        return
      }
      if (options.runnerCommands === undefined) {
        writeJson(response, 501, { error: { type: 'capability_denied' } })
        return
      }
      writeJson(response, 200, { object: 'list', data: options.runnerCommands })
      return
    }
    const closeSessionMatch = /^\/v1\/sessions\/([^/]+)\/close$/u.exec(path)
    if (request.method === 'POST' && closeSessionMatch !== null) {
      const session = nativeSessions.get(decodeURIComponent(closeSessionMatch[1] ?? ''))
      if (session === undefined) {
        writeJson(response, 404, { error: { type: 'not_found_error' } })
        return
      }
      if (Array.from(runs.values()).some((run) => run.sessionId === session.id && !run.terminal)) {
        writeJson(response, 409, { error: { type: 'active_run' } })
        return
      }
      if (!closedSessions.includes(session.id)) closedSessions.push(session.id)
      writeJson(response, 200, { closed: true, session: sessionView(session) })
      return
    }
    const steerMatch = /^\/v1\/sessions\/([^/]+)\/steer$/u.exec(path)
    if (request.method === 'POST' && steerMatch !== null) {
      // Mirrors cli-bridge `sessions/retained/control.ts` steer: the exact durable admission or 409,
      // a run that is no longer live 404, and one outcome per operation id.
      const sessionId = decodeURIComponent(steerMatch[1] ?? '')
      if (!nativeSessions.has(sessionId)) {
        writeJson(response, 404, { error: { type: 'not_found_error' } })
        return
      }
      const rawBody = await readBody(request)
      const body = JSON.parse(rawBody) as Record<string, unknown>
      const operationId = body.operationId
      const message = body.message
      const ref = body.run
      if (
        typeof operationId !== 'string' ||
        typeof message !== 'string' ||
        message.length === 0 ||
        ref === null ||
        typeof ref !== 'object'
      ) {
        writeJson(response, 400, { error: { type: 'invalid_request_error' } })
        return
      }
      const exact = ref as Readonly<Record<string, unknown>>
      const runId = typeof exact.runId === 'string' ? exact.runId : ''
      const acknowledgement = (status: string) => ({
        operationId,
        kind: 'steer',
        sessionId,
        runId,
        status,
        ...(status === 'accepted' ? {} : { retryable: false }),
      })
      const run = runs.get(runId)
      if (
        run === undefined ||
        exact.sessionId !== sessionId ||
        run.sessionId !== sessionId ||
        run.executionId !== exact.executionId ||
        run.digest !== exact.requestDigest ||
        run.provider !== exact.provider ||
        run.environmentId !== exact.environmentId ||
        options.refuseSteers === true
      ) {
        writeJson(response, 409, acknowledgement('conflict'))
        return
      }
      if (options.steerFault === 'never-arrives' && !run.terminal) {
        response.destroy()
        return
      }
      const digest = sha256(rawBody)
      const previous = steerOperations.get(operationId)
      if (previous !== undefined) {
        if (options.steerFault === 'every-answer') response.destroy()
        else if (previous.digest !== digest) writeJson(response, 409, acknowledgement('conflict'))
        else
          writeJson(
            response,
            previous.status,
            acknowledgement(previous.status === 200 ? 'accepted' : 'unknown_run'),
          )
        return
      }
      if (run.terminal) {
        steerOperations.set(operationId, { digest, status: 404 })
        writeJson(response, 404, acknowledgement('unknown_run'))
        return
      }
      steerOperations.set(operationId, { digest, status: 200 })
      steers.push({ sessionId, operationId, message, run: exact })
      // The running native session takes the input; its later output shows the use.
      if (run.canonical?.take === undefined) progressRun(run, message)
      else run.canonical.take(message)
      if (options.steerFault !== undefined) response.destroy()
      else writeJson(response, 200, acknowledgement('accepted'))
      return
    }
    const turnMatch = /^\/v1\/sessions\/([^/]+)\/turns$/u.exec(path)
    if (request.method === 'POST' && turnMatch !== null) {
      const session = nativeSessions.get(decodeURIComponent(turnMatch[1] ?? ''))
      if (session === undefined) {
        writeJson(response, 404, { error: { type: 'not_found_error' } })
        return
      }
      const rawBody = await readBody(request)
      const body = JSON.parse(rawBody) as Record<string, unknown>
      const runId = body.run_id
      const coordinates = coordinatesFromBody(body, session.id)
      if (typeof runId !== 'string' || runId.length === 0 || coordinates === undefined) {
        writeJson(response, 400, { error: { type: 'missing_run_coordinates' } })
        return
      }
      const digest = sha256(rawBody)
      const existing = runs.get(runId)
      if (existing !== undefined && existing.digest !== digest) {
        writeJson(response, 409, { error: { type: 'run_exists' } })
        return
      }
      requests.push({
        ...(authorization === undefined ? {} : { authorization }),
        body,
        rawBody,
        runId,
        sessionId: session.id,
        session,
      })
      // The session binds the profile, model, and workspace for every native turn.
      const materialization = {
        agent_profile: session.body.agent_profile,
        model: session.model,
        ...(session.body.cwd === undefined ? {} : { cwd: session.body.cwd }),
      }
      const text = responseText(options.responseText, body)
      const frames = runtimeResponseFrames(
        materialization,
        text,
        options.estimatedCostUsd,
        options.usage,
        options.tools,
      )
      const run: RetainedFixtureRun =
        existing ??
        (options.nativeRunner === undefined
          ? {
              id: runId,
              digest,
              body,
              ...coordinates,
              frames: options.holdStreams ? frames.slice(0, 1) : [...frames],
              pendingFrames: options.holdStreams ? frames.slice(1) : [],
              readers: new Set<ServerResponse>(),
              status: options.holdStreams ? 'running' : 'done',
              terminal: !options.holdStreams,
            }
          : {
              id: runId,
              digest,
              body,
              ...coordinates,
              frames: [],
              pendingFrames: [],
              readers: new Set<ServerResponse>(),
              canonical: {},
              status: 'running',
              terminal: false,
            })
      runs.set(runId, run)
      if (existing === undefined && options.nativeRunner !== undefined) {
        emitCanonical(run, { type: 'status', status: 'started' })
        options.nativeRunner(nativeTurnOf(run))
      }
      response.writeHead(202, { 'content-type': 'application/json', ...coordinateHeaders(run) })
      response.end(
        JSON.stringify({
          session: sessionView(session),
          run: runView(run),
          context_boundary: null,
        }),
      )
      return
    }
    if (request.method !== 'POST' || path !== '/v1/chat/completions') {
      response.writeHead(404).end()
      return
    }

    const rawBody = await readBody(request)
    const body = JSON.parse(rawBody) as Record<string, unknown>
    const requestedRunId = body.run_id ?? request.headers['x-run-id']
    const unbound = typeof requestedRunId !== 'string' || requestedRunId.length === 0
    if (unbound && options.answerValidation === true && body.stream === false) {
      writeJson(response, 200, {
        object: 'chat.completion',
        model: body.model,
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: responseText(options.responseText, body) },
            finish_reason: 'stop',
          },
        ],
      })
      return
    }
    if (typeof requestedRunId !== 'string' || requestedRunId.length === 0) {
      writeJson(response, 400, { error: { type: 'missing_run_id' } })
      return
    }
    const coordinates = coordinatesFromBody(body, body.session_id)
    if (coordinates === undefined) {
      writeJson(response, 400, { error: { type: 'missing_run_coordinates' } })
      return
    }
    const runId = requestedRunId
    if (typeof body.session_id === 'string') oneShotSessionIds.add(body.session_id)
    const existing = runs.get(runId)
    const digest = existing?.digest ?? sha256(rawBody)
    requests.push({
      ...(authorization === undefined ? {} : { authorization }),
      body,
      rawBody,
      runId,
      ...(typeof request.headers['x-session-id'] === 'string'
        ? { sessionId: request.headers['x-session-id'] }
        : {}),
    })
    const text = responseText(options.responseText, body)
    const frames = runtimeResponseFrames(
      body,
      text,
      options.estimatedCostUsd,
      options.usage,
      options.tools,
    )
    const run =
      existing ??
      ({
        id: runId,
        digest,
        body,
        ...coordinates,
        frames: options.holdStreams ? frames.slice(0, 1) : [...frames],
        pendingFrames: options.holdStreams ? frames.slice(1) : [],
        readers: new Set<ServerResponse>(),
        status: options.holdStreams ? 'running' : 'done',
        terminal: !options.holdStreams,
      } satisfies RetainedFixtureRun)
    if (body.stream === false) {
      runs.set(runId, run)
      response.writeHead(200, { 'content-type': 'application/json', ...coordinateHeaders(run) })
      response.end(
        JSON.stringify(runtimeResponseResult(body, text, options.estimatedCostUsd, options.usage)),
      )
      return
    }
    runs.set(runId, run)
    if (options.holdStreams) await attachReader(run, response)
    else {
      response.writeHead(200, runHeaders(run))
      response.end(runtimeResponseStream(run.frames))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address() as AddressInfo
  return {
    endpoint: `http://127.0.0.1:${address.port}`,
    requests,
    sessions,
    closedSessions,
    cancellations,
    replays,
    steers,
    identityConflicts,
    contextTransfers: admittedContextTransfers,
    sessionLists,
    complete: (runId) => {
      if (runId !== undefined) {
        const run = runs.get(runId)
        if (run !== undefined) completeRun(run)
        return
      }
      for (const run of runs.values()) completeRun(run)
    },
    progress: (text, runId) => {
      for (const run of runs.values())
        if (runId === undefined || run.id === runId) progressRun(run, text)
    },
    fail: (error, runId) => {
      for (const run of runs.values())
        if (runId === undefined || run.id === runId) failRun(run, error)
    },
    stash: (text, runId) => {
      for (const run of runs.values())
        if (runId === undefined || run.id === runId) progressRun(run, text, false)
    },
    dropReaders: (runId) => {
      for (const run of runs.values()) {
        if (runId !== undefined && run.id !== runId) continue
        for (const reader of run.readers) reader.destroy()
        run.readers.clear()
      }
    },
    slowStatusReads: (count, delayMs) => {
      slowStatus = { count, delayMs }
    },
    close: async () => {
      for (const [timer, release] of delayedReads) {
        clearTimeout(timer)
        release()
      }
      delayedReads.clear()
      for (const run of runs.values()) finishReaders(run)
      for (const response of heldStatusReads) {
        response.writeHead(503, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { type: 'status_unavailable' } }))
      }
      await closeServer(server)
    },
  }
}
