import {
  type AgentInteractiveSessionControlClaim,
  type AgentInteractiveSessionPromptAcknowledgement,
  type AgentInteractiveSessionRef,
  AgentInteractiveSessionRefSchema,
  type AgentInteractiveSessionStart,
  canonicalCandidateDigest,
} from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentCapabilities,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
  AgentTurnResult,
} from '@tangle-network/agent-interface/environment-provider'

function digest(seed: string): `sha256:${string}` {
  return `sha256:${seed.repeat(64).slice(0, 64)}`
}

const capabilities: AgentEnvironmentCapabilities = {
  profile: {
    namedProfiles: true,
    systemPrompt: { replace: true, append: true },
    instructions: true,
    tools: true,
    permissions: true,
    mcp: true,
    subagents: true,
    resources: { files: true, instructions: true },
    runtimeUpdate: true,
    validation: true,
  },
  streaming: { live: true, replay: true, detach: true, turnIdempotency: true },
  sessions: { continue: true, list: true, messages: true },
  workspace: { read: true, write: true, exec: true, git: true, upload: true, download: true },
  branching: { checkpoint: true, fork: true },
  placement: true,
  usage: true,
  confidential: false,
  retainedControl: {
    exactRunIdentity: true,
    resultIdentity: true,
    eventIdentity: true,
    cancellationIdempotency: true,
  },
  interactiveAgent: {
    start: true,
    control: true,
    status: true,
    attach: true,
    reattach: true,
    sendPrompt: true,
    input: true,
    resize: true,
    stop: true,
  },
}

/**
 * One provider-owned coding-agent process with the Sandbox's exact control semantics: a
 * compare-and-swap control generation, and a prompt ledger that replays a held operation id and
 * refuses the same id with different material. Every `AgentEnvironmentProvider` built from one
 * instance reaches the same process, as two Braid processes reach one Sandbox.
 */
export class InteractiveEnvironmentFixture {
  readonly prompts: string[] = []
  readonly stopEnvironmentIds: string[] = []
  readonly destroyedIds: string[] = []
  creates = 0
  /** The idempotency key of each create, in order. */
  readonly createKeys: Array<string | undefined> = []
  /** Each request to start the runner, in order. */
  readonly starts: AgentInteractiveSessionStart[] = []
  attaches = 0
  /** First attach closes with code 1001; a later attach stays open until the caller stops it. */
  attachPlan: Array<'shutdown' | 'live'> = []
  sessionState: 'running' | 'unknown' = 'running'
  stopEffect: 'stopped' | 'unknown' = 'stopped'
  destroyError = false
  #ref: AgentInteractiveSessionRef | undefined
  #generation = 0
  #running = true
  /** Set once the runner ended by itself, as when its user quits it inside the terminal. */
  #exitCode: number | undefined
  readonly #promptLedger = new Map<string, AgentInteractiveSessionPromptAcknowledgement>()
  readonly #environmentId = 'interactive-fixture-environment'
  /** What the provider observed beside the terminal, in order, each under a stable id. */
  readonly #observed: AgentEnvironmentEvent[] = []
  #observedWaiters: Array<() => void> = []
  /** Usage the provider reports for the whole terminal session once asked for its result. */
  observedUsage: AgentTurnResult['usage']
  /** Reads of the observer stream, by the cursor each one resumed after. */
  readonly observedReads: Array<string | undefined> = []
  /** Reads of the observer stream open now, and the most that were ever open at once. */
  observedOpen = 0
  observedOpenMost = 0

  /** The runner ends by itself: its user quit it inside the terminal. The stream then closes. */
  exit(code = 0): void {
    this.#running = false
    this.#exitCode = code
    for (const wake of this.#observedWaiters.splice(0)) wake()
  }

  /** The provider derives one canonical event from the runner inside the terminal. */
  observe(type: string, data: Record<string, unknown>): string {
    const id = `observed-${this.#observed.length + 1}`
    this.#observed.push({ type, data, id })
    for (const wake of this.#observedWaiters.splice(0)) wake()
    return id
  }

  /**
   * Events after `since` (exclusive). An empty read stays open briefly, as a live stream does, and
   * `ended` says the process exited, which is when a provider closes the stream.
   */
  async observedAfter(
    since: string | undefined,
    holdMs = 200,
  ): Promise<{ readonly events: readonly AgentEnvironmentEvent[]; readonly ended: boolean }> {
    const index = since === undefined ? -1 : this.#observed.findIndex((event) => event.id === since)
    if (since !== undefined && index < 0) throw new Error(`Unknown observer cursor: ${since}`)
    if (index + 1 >= this.#observed.length && this.#running) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, holdMs)
        this.#observedWaiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
    return { events: this.#observed.slice(index + 1), ended: !this.#running }
  }

  /** The terminal session's result, bound to the exact run the session started with. */
  observedResult(): AgentTurnResult {
    const run = this.#ref?.run
    if (run === undefined) throw new Error('the interactive process has not started')
    // A released environment keeps nothing: usage read after the release is usage lost.
    if (this.destroyedIds.includes(this.#environmentId)) {
      throw new Error('the environment was released before its result was read')
    }
    return {
      text: '',
      success: true,
      sessionId: run.sessionId,
      ...(this.observedUsage === undefined ? {} : { usage: this.observedUsage }),
      metadata: {
        runId: run.runId,
        executionId: run.executionId,
        requestDigest: run.requestDigest,
      },
    }
  }

  noteAttach(): 'shutdown' | 'live' {
    const plan = this.attachPlan[this.attaches] ?? 'live'
    this.attaches += 1
    return plan
  }

  provider(): AgentEnvironmentProvider {
    const environment = this.#environment()
    return {
      name: 'tangle-sandbox',
      capabilities: async () => capabilities,
      create: async (input) => {
        this.creates += 1
        this.createKeys.push(input.idempotencyKey)
        return environment
      },
      get: async (id) =>
        this.destroyedIds.includes(this.#environmentId) || id !== this.#environmentId
          ? null
          : environment,
    }
  }

  #control(ref: AgentInteractiveSessionRef): AgentInteractiveSessionControlClaim {
    return {
      refDigest: canonicalCandidateDigest(ref),
      generation: this.#generation,
      leaseId: `interactive-lease-${this.#generation}`,
      holderId: 'braid',
      expiresAt: '2126-08-16T00:00:00.000Z',
    }
  }

  #environment(): AgentEnvironment {
    return {
      id: this.#environmentId,
      provider: 'tangle-sandbox',
      status: async () => 'running',
      async *stream() {},
      dispatch: async () => {
        throw new Error('an interactive run never dispatches a headless turn')
      },
      startInteractive: async (request: AgentInteractiveSessionStart) => {
        this.starts.push(request)
        this.#ref ??= AgentInteractiveSessionRefSchema.parse({
          run: request.run,
          preparationReceipt: preparationReceipt(request),
          incarnationId: 'interactive-fixture-incarnation',
          startedAt: '2026-10-28T00:00:00.000Z',
        })
        return this.#ref
      },
      interactive: () => {
        const ref = this.#ref
        if (ref === undefined) throw new Error('the interactive process has not started')
        return {
          ref,
          claimControl: async (request, options) => {
            options?.signal?.throwIfAborted()
            if (request.expectedGeneration !== this.#generation) {
              return {
                operationId: request.operationId,
                requestDigest: request.requestDigest,
                ref,
                status: 'conflict' as const,
                conflictReason: 'generation_mismatch' as const,
                currentGeneration: this.#generation,
              }
            }
            this.#generation += 1
            return {
              operationId: request.operationId,
              requestDigest: request.requestDigest,
              ref,
              status: 'accepted' as const,
              control: this.#control(ref),
            }
          },
          status: async () => {
            if (this.sessionState === 'unknown') {
              return {
                state: 'unknown' as const,
                ref,
                message: 'terminal connection closed',
                retryable: true,
              }
            }
            return this.#running
              ? { state: 'running' as const, ref }
              : {
                  state: 'exited' as const,
                  ref,
                  endedAt: '2026-10-28T00:05:00.000Z',
                  ...(this.#exitCode === undefined
                    ? { reason: 'stopped' as const }
                    : { reason: 'exited' as const, exitCode: this.#exitCode }),
                }
          },
          attach: async () => {
            throw new Error('the steer proof attaches no terminal')
          },
          sendPrompt: async (command, options) => {
            options?.signal?.throwIfAborted()
            const held = this.#promptLedger.get(command.operationId)
            if (held !== undefined) {
              return held.requestDigest === command.requestDigest
                ? { ...held, control: command.control, status: 'replayed' as const }
                : {
                    operationId: command.operationId,
                    requestDigest: command.requestDigest,
                    ref,
                    control: command.control,
                    status: 'conflict' as const,
                    existingRequestDigest: held.requestDigest,
                  }
            }
            if (command.control.generation !== this.#generation) {
              throw new Error('Interactive control claim is stale')
            }
            const acknowledgement = {
              operationId: command.operationId,
              requestDigest: command.requestDigest,
              ref,
              control: command.control,
              status: 'accepted' as const,
            }
            this.#promptLedger.set(command.operationId, acknowledgement)
            this.prompts.push(command.prompt)
            return acknowledgement
          },
          stop: async (command) => {
            this.stopEnvironmentIds.push(command.ref.run.environmentId)
            if (this.stopEffect === 'unknown') {
              return {
                operationId: command.operationId,
                requestDigest: command.requestDigest,
                ref,
                control: command.control,
                status: 'unknown' as const,
                effect: 'unknown' as const,
              }
            }
            this.#running = false
            return {
              operationId: command.operationId,
              requestDigest: command.requestDigest,
              ref,
              control: command.control,
              status: 'accepted' as const,
              effect: 'stopped' as const,
            }
          },
        }
      },
      destroy: async () => {
        if (this.destroyError) throw new Error('sandbox delete failed')
        this.destroyedIds.push(this.#environmentId)
      },
    }
  }
}

function preparationReceipt(request: AgentInteractiveSessionStart) {
  const receipt = {
    kind: 'agent-execution-preparation' as const,
    schemaVersion: 1 as const,
    preparationId: 'interactive-fixture-preparation',
    requestDigest: request.run.requestDigest,
    authoredProfileDigest: request.requestedProfileDigest,
    effectiveProfileDigest: request.requestedProfileDigest,
    backend: 'test-backend',
    harness: request.profile.harness,
    harnessVersion: 'test-harness-1',
    resolvedModel: {
      requested: request.profile.model?.default ?? 'test-model',
      resolved: request.profile.model?.default ?? 'test-model',
    },
    workspace: {
      leaseId: 'interactive-fixture-workspace-lease',
      provider: 'tangle-sandbox',
      identityDigest: digest('2'),
      isolation: 'per-run' as const,
      sourceSnapshotDigest: digest('3'),
      sourceSnapshotPolicy: {
        kind: 'provider-declared' as const,
        name: 'test-snapshot',
        version: 1,
        digest: digest('4'),
      },
      preparedWorkspaceDigest: digest('5'),
      profileActivationDigest: digest('6'),
    },
    axisResults: [],
    executionPlanDigest: digest('7'),
    materializer: { name: 'test-materializer', version: '1' },
    expiresAtMs: 4102444800000,
  }
  return { ...receipt, digest: canonicalCandidateDigest(receipt) }
}
