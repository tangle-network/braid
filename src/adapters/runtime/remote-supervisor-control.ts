import {
  type CoordinationControlAccess,
  connectRemoteSupervisorControl,
  type RemoteSupervisorCancelResult,
  type RemoteSupervisorControl,
  type RemoteSupervisorSteerResult,
} from '@tangle-network/agent-runtime/kernel'

/**
 * Holds one Runtime owned-worker control connection per Discovery run, beside RemoteSupervisorWatcher's read
 * connections. The capability stays in process memory; results are Runtime's own acknowledgements, never queue
 * admission. A changed capability (a resumed run mints a new one) replaces the connection.
 */
export class RemoteSupervisorControlWatcher {
  readonly #connections = new Map<
    string,
    { readonly fingerprint: string; readonly control: RemoteSupervisorControl }
  >()

  async #connect(
    key: string,
    access: CoordinationControlAccess & { readonly fingerprint: string },
  ): Promise<RemoteSupervisorControl> {
    const current = this.#connections.get(key)
    if (current?.fingerprint === access.fingerprint) return current.control
    await current?.control.close().catch(() => undefined)
    this.#connections.delete(key)
    const control = await connectRemoteSupervisorControl({
      url: access.url,
      headers: access.headers,
      runId: access.runId,
      actorId: access.actorId,
    })
    this.#connections.set(key, { fingerprint: access.fingerprint, control })
    return control
  }

  async #use<T>(
    key: string,
    access: CoordinationControlAccess & { readonly fingerprint: string },
    action: (control: RemoteSupervisorControl) => Promise<T>,
    failure: string,
  ): Promise<T> {
    try {
      return await action(await this.#connect(key, access))
    } catch {
      const stale = this.#connections.get(key)
      this.#connections.delete(key)
      await stale?.control.close().catch(() => undefined)
      // Transport errors can carry the capability URL; the protected values never reach diagnostics.
      throw new Error(failure)
    }
  }

  steer(
    key: string,
    access: CoordinationControlAccess & { readonly fingerprint: string },
    workerId: string,
    instruction: string,
    interrupt?: boolean,
  ): Promise<RemoteSupervisorSteerResult> {
    return this.#use(
      key,
      access,
      (control) =>
        control.steer(workerId, instruction, interrupt === undefined ? undefined : { interrupt }),
      'Remote Runtime steering failed; the run may have ended or rotated its control handle',
    )
  }

  cancel(
    key: string,
    access: CoordinationControlAccess & { readonly fingerprint: string },
    workerId: string,
    reason?: string,
  ): Promise<RemoteSupervisorCancelResult> {
    return this.#use(
      key,
      access,
      (control) => control.cancel(workerId, reason),
      'Remote Runtime cancellation failed; the run may have ended or rotated its control handle',
    )
  }

  async close(): Promise<void> {
    const open = [...this.#connections.values()]
    this.#connections.clear()
    await Promise.allSettled(open.map(({ control }) => control.close()))
  }
}
