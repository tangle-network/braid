import type { DiscoveryRunHandles } from '../adapters/runtime/discovery-run-handles.js'
import { AgentActionDeclined } from '../ports/agent-attention.js'
import type { RemoteSupervisorControlWatcher } from '../adapters/runtime/remote-supervisor-control.js'

/** Shared #376 control path for the conversation graph and the operator queue. */
export class DiscoveryWorkerControl {
  #remoteControl: RemoteSupervisorControlWatcher | undefined
  /** Discovery handles live only in this process; the journal keeps the run id. */
  readonly #discoveryHandles = new Map<string, DiscoveryRunHandles>()
  /** Runtime's remote steer is not replay-safe, so a repeated operation id returns the first answer. */
  readonly #remoteOperations = new Map<string, Promise<DiscoveryWorkerControlResult>>()
  async handles(runId: string): Promise<DiscoveryRunHandles> {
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
        this.#discoveryHandles.get(runId)?.control ??
        (
          await this.handles(runId).catch((error: unknown) => {
            // Nothing has been asked of a worker yet.
            const reason = error instanceof Error ? error.message : String(error)
            throw new AgentActionDeclined(`${reason.replace(/\.$/u, '')}. Nothing was sent.`)
          })
        ).control
      if (access === undefined)
        throw new AgentActionDeclined(
          'This Discovery run has not handed over a control handle. Nothing was sent.',
        )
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

  async close(): Promise<void> {
    this.#discoveryHandles.clear()
    this.#remoteOperations.clear()
    await this.#remoteControl?.close()
  }
}
/** Runtime's own answer to a remote control: never request admission dressed as success. */
export interface DiscoveryWorkerControlResult {
  readonly status: 'acknowledged' | 'refused'
  readonly effect: string
  readonly detail?: string
}
