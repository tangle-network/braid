import type { DiscoveryRunHandles } from '../adapters/runtime/discovery-run-handles.js'
import type { RemoteSupervisorWatcher } from '../adapters/runtime/remote-supervisor.js'
import type { RemoteSupervisorControlWatcher } from '../adapters/runtime/remote-supervisor-control.js'
import type {
  RuntimeSupervisorController,
  SupervisorCancelResult,
  SupervisorWorkerAttachResult,
  SupervisorWorkerCancelResult,
  SupervisorWorkerSteerResult,
} from '../adapters/runtime/supervisor-control.js'
import type {
  RuntimeSupervisorSnapshotPort,
  SupervisorWatchOptions,
  TopSnapshot,
} from '../adapters/runtime/supervisor-watch.js'
import type { AnalysisApplicationHost } from './analysis-types.js'
import { commitRemoteSupervisorProjection } from './remote-supervisor-projection.js'
import type { SupervisorRecord } from '../domain/entities.js'
import {
  commitSupervisorProjection,
  type SupervisionRecords,
  type SupervisorProjection,
  type SupervisorSnapshotRequest,
  type SupervisorWatchRequest,
} from './supervisor-projection.js'

export class SupervisorService {
  readonly #host: AnalysisApplicationHost
  #watcher: RuntimeSupervisorSnapshotPort | undefined
  #controller: RuntimeSupervisorController | undefined
  #watcherLoad: Promise<RuntimeSupervisorSnapshotPort> | undefined
  #controllerLoad: Promise<RuntimeSupervisorController> | undefined
  #projectionQueue: Promise<void> = Promise.resolve()
  #remote: RemoteSupervisorWatcher | undefined
  #remoteControl: RemoteSupervisorControlWatcher | undefined
  /** Discovery handles live only in this process; the journal keeps the run id. */
  readonly #discoveryHandles = new Map<string, DiscoveryRunHandles>()
  /** Runtime's remote steer is not replay-safe, so a repeated operation id returns the first answer. */
  readonly #remoteOperations = new Map<string, Promise<DiscoveryWorkerControlResult>>()
  #activeRemote:
    | { readonly rootDir: string; readonly conversationId: string; readonly source: RemoteSource }
    | undefined

  constructor(
    host: AnalysisApplicationHost,
    options: {
      readonly watcher?: RuntimeSupervisorSnapshotPort
      readonly controller?: RuntimeSupervisorController
    } = {},
  ) {
    this.#host = host
    this.#watcher = options.watcher
    this.#controller = options.controller
  }

  async snapshot(input: SupervisorSnapshotRequest): Promise<SupervisionRecords> {
    const remote = this.#remoteSource(input)
    if (remote !== undefined) return this.#remoteSnapshot(input, remote)
    const watcher = await this.#loadWatcher()
    const raw =
      input.runDir === undefined
        ? watcher.snapshot(input.rootDir)
        : await watcher.snapshot(input.rootDir, { runDir: input.runDir })
    return this.#commit(input, raw)
  }

  reconnect(input: SupervisorSnapshotRequest): Promise<SupervisionRecords> {
    return this.snapshot(input)
  }

  #remoteSource(input: SupervisorSnapshotRequest): RemoteSource | undefined {
    if (input.runDir !== undefined) {
      if (input.remoteEndpointEnv !== undefined || input.discoveryRunId !== undefined)
        throw new Error('A durable runDir cannot be combined with a remote endpoint')
      return undefined
    }
    if (input.remoteEndpointEnv !== undefined && input.discoveryRunId !== undefined)
      throw new Error(
        'Choose one remote Runtime source: an environment reference or a Discovery run',
      )
    if (input.remoteEndpointEnv !== undefined)
      return { kind: 'environment', name: input.remoteEndpointEnv }
    if (input.discoveryRunId !== undefined) return { kind: 'discovery', name: input.discoveryRunId }
    const state = this.#host.currentState()
    const selected = state.workers.find((worker) => String(worker.id) === input.workerId)
    const owner =
      selected === undefined
        ? undefined
        : state.supervisors.find((record) => record.id === selected.supervisorId)
    const selectedSource =
      owner?.conversationId === state.conversationId && owner?.runtimeRoot === input.rootDir
        ? sourceOf(owner)
        : undefined
    const active = this.#activeRemote
    const attached = state.supervisors.find(
      (record) =>
        record.runtimeRoot === input.rootDir &&
        record.conversationId === state.conversationId &&
        sourceOf(record) !== undefined,
    )
    return (
      selectedSource ??
      (active?.rootDir === input.rootDir && active.conversationId === state.conversationId
        ? active.source
        : undefined) ??
      (attached === undefined ? undefined : sourceOf(attached))
    )
  }

  async #remoteSnapshot(
    input: SupervisorSnapshotRequest,
    source: RemoteSource,
  ): Promise<SupervisionRecords> {
    const state = this.#host.currentState()
    const conversationId = state.conversationId
    if (conversationId === null)
      throw new Error('Open a conversation before reading a remote Runtime tree')
    const selected = state.workers.find((worker) => String(worker.id) === input.workerId)
    const owner =
      selected === undefined
        ? undefined
        : state.supervisors.find((record) => record.id === selected.supervisorId)
    const ownerSource = owner === undefined ? undefined : sourceOf(owner)
    const workerId =
      ownerSource?.kind === source.kind &&
      ownerSource.name === source.name &&
      owner?.conversationId === conversationId
        ? selected?.runtimeId
        : undefined
    const run = this.#projectionQueue.then(async () => {
      if (this.#remote === undefined) {
        const { RemoteSupervisorWatcher } = await import('../adapters/runtime/remote-supervisor.js')
        this.#remote = new RemoteSupervisorWatcher()
      }
      let projected: Parameters<typeof commitRemoteSupervisorProjection>[2]
      let observation: Awaited<ReturnType<RemoteSupervisorWatcher['snapshot']>>
      if (source.kind === 'discovery') {
        const handles = await this.#askDiscovery(source.name)
        observation = await this.#remote.read(`discovery:${source.name}`, handles.read, workerId)
        projected = {
          kind: 'discovery',
          discoveryRunId: source.name,
          remoteControl: handles.control !== undefined,
        }
      } else {
        observation = await this.#remote.snapshot(source.name, workerId)
        projected = { kind: 'environment', remoteEndpointEnv: source.name }
      }
      if (this.#host.currentState().conversationId !== conversationId)
        throw new Error('The conversation changed during the remote read; open its graph again')
      const projection = await commitRemoteSupervisorProjection(
        this.#host,
        input,
        projected,
        observation,
      )
      this.#activeRemote = { rootDir: input.rootDir, conversationId, source }
      return projection
    })
    this.#projectionQueue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async #askDiscovery(runId: string): Promise<DiscoveryRunHandles> {
    const { requestDiscoveryRunHandles } = await import(
      '../adapters/runtime/discovery-run-handles.js'
    )
    try {
      const handles = await requestDiscoveryRunHandles(runId)
      this.#discoveryHandles.set(runId, handles)
      return handles
    } catch (error) {
      this.#discoveryHandles.delete(runId)
      throw error
    }
  }

  /** Steer one worker of an attached Discovery run through Runtime's control capability and return its answer. */
  steerDiscoveryWorker(
    runId: string,
    runtimeWorkerId: string,
    operationId: string,
    message: string,
    interrupt?: boolean,
  ): Promise<DiscoveryWorkerControlResult> {
    return this.#remoteOperation(
      operationId,
      async (control, access) => {
        const answer = await control.steer(
          `discovery:${runId}`,
          access,
          runtimeWorkerId,
          message,
          interrupt,
        )
        return answer.delivered
          ? { status: 'acknowledged', effect: 'delivered' }
          : { status: 'refused', effect: answer.outcome, detail: answer.reason }
      },
      runId,
    )
  }

  /** Cancel one worker of an attached Discovery run; `released` means Runtime dropped it from the queue. */
  cancelDiscoveryWorker(
    runId: string,
    runtimeWorkerId: string,
    operationId: string,
    reason?: string,
  ): Promise<DiscoveryWorkerControlResult> {
    return this.#remoteOperation(
      operationId,
      async (control, access) => {
        const answer = await control.cancel(`discovery:${runId}`, access, runtimeWorkerId, reason)
        if ('cancelled' in answer) return { status: 'acknowledged', effect: 'cancelled' }
        if ('released' in answer) return { status: 'acknowledged', effect: 'released' }
        return { status: 'refused', effect: answer.error, detail: answer.reason }
      },
      runId,
    )
  }

  #remoteOperation(
    operationId: string,
    action: (
      control: RemoteSupervisorControlWatcher,
      access: NonNullable<DiscoveryRunHandles['control']>,
    ) => Promise<DiscoveryWorkerControlResult>,
    runId: string,
  ): Promise<DiscoveryWorkerControlResult> {
    const prior = this.#remoteOperations.get(operationId)
    if (prior !== undefined) return prior
    const result = (async () => {
      const access =
        this.#discoveryHandles.get(runId)?.control ?? (await this.#askDiscovery(runId)).control
      if (access === undefined)
        throw new Error('This Discovery run has not handed over a control handle')
      if (this.#remoteControl === undefined) {
        const { RemoteSupervisorControlWatcher } = await import(
          '../adapters/runtime/remote-supervisor-control.js'
        )
        this.#remoteControl = new RemoteSupervisorControlWatcher()
      }
      try {
        return await action(this.#remoteControl, access)
      } catch (error) {
        // A resumed or rotated run hands over a new capability; ask the socket again next time.
        this.#discoveryHandles.delete(runId)
        throw error
      }
    })()
    this.#remoteOperations.set(operationId, result)
    if (this.#remoteOperations.size > 256)
      this.#remoteOperations.delete(this.#remoteOperations.keys().next().value as string)
    return result
  }

  async *watch(input: SupervisorWatchRequest): AsyncGenerator<SupervisorProjection, void, void> {
    if (input.runDir !== undefined) this.#remoteSource(input)
    const watcher = await this.#loadWatcher()
    const options: SupervisorWatchOptions = {
      ...(input.runDir === undefined ? {} : { runDir: input.runDir }),
      ...(input.intervalMs === undefined ? {} : { intervalMs: input.intervalMs }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    }
    for await (const raw of watcher.watch(input.rootDir, options)) {
      yield await this.#commit(input, raw)
    }
  }

  #commit(input: SupervisorSnapshotRequest, raw: TopSnapshot): Promise<SupervisorProjection> {
    const result = this.#projectionQueue.then(() =>
      commitSupervisorProjection(this.#host, input, raw),
    )
    this.#projectionQueue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  async steerWorker(
    rootDir: string,
    supervisorId: string,
    workerId: string,
    operationId: string,
    message: string,
    source?: string,
    interrupt?: boolean,
  ): Promise<SupervisorWorkerSteerResult> {
    const controller = await this.#loadController()
    return controller.steerWorker(
      rootDir,
      supervisorId,
      workerId,
      operationId,
      message,
      source,
      interrupt,
    )
  }

  async cancelWorker(
    rootDir: string,
    supervisorId: string,
    workerId: string,
    operationId: string,
    reason?: string,
    source?: string,
  ): Promise<SupervisorWorkerCancelResult> {
    const controller = await this.#loadController()
    return controller.cancelWorker(rootDir, supervisorId, workerId, operationId, reason, source)
  }

  async cancelSupervisor(
    rootDir: string,
    supervisorId: string,
    operationId: string,
    reason?: string,
    source?: string,
  ): Promise<SupervisorCancelResult> {
    const controller = await this.#loadController()
    return controller.cancelSupervisor(rootDir, supervisorId, operationId, reason, source)
  }

  async attachWorker(
    rootDir: string,
    supervisorId: string,
    workerId: string,
    signal?: AbortSignal,
  ): Promise<SupervisorWorkerAttachResult> {
    const controller = await this.#loadController()
    return controller.attachWorker(rootDir, supervisorId, workerId, signal)
  }

  #loadWatcher(): Promise<RuntimeSupervisorSnapshotPort> {
    if (this.#watcher !== undefined) return Promise.resolve(this.#watcher)
    if (this.#watcherLoad !== undefined) return this.#watcherLoad
    this.#watcherLoad = import('../adapters/runtime/supervisor-watch.js').then(
      ({ RuntimeSupervisorWatcher }) => {
        const watcher = new RuntimeSupervisorWatcher()
        this.#watcher = watcher
        return watcher
      },
    )
    return this.#watcherLoad
  }

  #loadController(): Promise<RuntimeSupervisorController> {
    if (this.#controller !== undefined) return Promise.resolve(this.#controller)
    if (this.#controllerLoad !== undefined) return this.#controllerLoad
    this.#controllerLoad = Promise.all([
      this.#loadWatcher(),
      import('../adapters/runtime/supervisor-control.js'),
    ]).then(([watcher, { RuntimeSupervisorController }]) => {
      const controller = new RuntimeSupervisorController({ watcher })
      this.#controller = controller
      return controller
    })
    return this.#controllerLoad
  }
}

type RemoteSource = { readonly kind: 'environment' | 'discovery'; readonly name: string }

function sourceOf(record: SupervisorRecord): RemoteSource | undefined {
  if (record.remoteEndpointEnv !== undefined)
    return { kind: 'environment', name: record.remoteEndpointEnv }
  if (record.discoveryRunId !== undefined) return { kind: 'discovery', name: record.discoveryRunId }
  return undefined
}

/** Runtime's own answer to a remote control: never request admission dressed as success. */
export interface DiscoveryWorkerControlResult {
  readonly status: 'acknowledged' | 'refused'
  readonly effect: string
  readonly detail?: string
}

export type {
  SupervisorProjection,
  SupervisorRunBinding,
  SupervisorSnapshotRequest,
  SupervisorWatchRequest,
} from './supervisor-projection.js'
export type {
  SupervisorCancelResult,
  SupervisorWorkerAttachResult,
  SupervisorWorkerCancelResult,
  SupervisorWorkerSteerResult,
}
