import type { BraidEvent } from '../domain/events.js'
import { isLiveRunStatus, type BraidRun, type BraidState } from '../domain/state.js'
import type { ControlReceipt, ShutdownReceipt } from './application-types.js'
import { AppError } from './errors.js'
import { shutdownRequestDigest } from './operation-ledger.js'
import type { RunLedger } from './run-ledger.js'

export interface ShutdownControllerInput {
  readonly operationId: string
  readonly mode?: 'wait' | 'detach' | 'cancel'
  readonly state: () => BraidState
  readonly ownsRun?: (runId: string) => boolean
  readonly ledger: RunLedger
  readonly commit: (event: BraidEvent, admit?: (state: BraidState) => boolean) => Promise<boolean>
  readonly cancelRun: (input: {
    readonly operationId: string
    readonly runId: string
    readonly reason: string
    readonly terminalStatus: 'aborted'
    readonly legacy: true
  }) => Promise<ControlReceipt>
  readonly detachRun: (input: {
    readonly operationId: string
    readonly runId: string
  }) => Promise<ControlReceipt>
  readonly waitForIdle: () => Promise<BraidState>
}

export function shutdownApplication(input: ShutdownControllerInput): ShutdownReceipt {
  const mode = input.mode ?? 'wait'
  const digest = shutdownRequestDigest(input.operationId, mode)
  const previous = input.ledger.getShutdown(input.operationId)
  if (previous && previous.digest !== digest) throw conflict(input.operationId)
  if (previous || confirmedReplay(input, digest))
    return {
      operationId: input.operationId,
      revision: input.state().revision,
      replayed: true,
      completion: Promise.resolve(previous?.completion).then(() => structuredClone(input.state())),
    }
  const idle = ownedLiveRuns(input).length === 0
  const completion = (async () => {
    const claimed = await input.commit(
      { kind: 'application.shutdown.requested', operationId: input.operationId, mode },
      (current) => !current.operations.some((op) => op.id === input.operationId),
    )
    if (claimed) {
      await completeShutdown(input, ownedLiveRuns(input))
      await input.commit({ kind: 'application.shutdown.completed', operationId: input.operationId })
    } else {
      confirmedReplay(input, digest)
    }
    return input.state()
  })()
  input.ledger.setShutdown(input.operationId, { digest, completion })
  return {
    operationId: input.operationId,
    revision: input.state().revision,
    replayed: false,
    ...(idle ? { outcome: 'idle' as const } : {}),
    ...(input.mode === 'cancel' ? { outcome: 'cancelled' as const } : {}),
    ...(input.mode === 'detach' ? { outcome: 'detached' as const } : {}),
    completion: completion.then(() => structuredClone(input.state())),
  }
}

function ownedLiveRuns(input: ShutdownControllerInput): BraidRun[] {
  return input.state().runs.filter(
    (run) => isLiveRunStatus(run.status) && input.ownsRun?.(run.id) !== false,
  )
}

function conflict(id: string): AppError {
  return new AppError('OPERATION_CONFLICT', `Operation ${id} was already used with different input`)
}

/** The operation survives snapshot compaction as well as replay from the full journal. */
function confirmedReplay(input: ShutdownControllerInput, digest: string): boolean {
  const stored = input.state().operations.find((op) => op.id === input.operationId)
  if (!stored) return false
  if (stored.requestDigest === digest && stored.status === 'terminal') return true
  if (
    stored.requestDigest !== digest &&
    stored.requestDigest !== shutdownRequestDigest(input.operationId)
  )
    throw conflict(input.operationId)
  throw new AppError(
    'SHUTDOWN_UNCONFIRMED',
    'The earlier shutdown was never confirmed. Check the runs and use a new operation ID.',
  )
}

async function completeShutdown(
  input: ShutdownControllerInput,
  runs: readonly BraidRun[],
): Promise<BraidState> {
  if (runs.length === 0) return input.state()
  if (input.mode === 'cancel') {
    await Promise.all(
      runs.map(async (run) => {
        const receipt = await input.cancelRun({
          operationId: `${input.operationId}:cancel:${run.id}`,
          runId: run.id,
          reason: 'Braid is shutting down',
          terminalStatus: 'aborted',
          legacy: true,
        })
        await confirmedControl(receipt)
      }),
    )
    return input.state()
  }
  if (input.mode === 'detach') {
    await Promise.all(
      runs.map(async (run) => {
        const receipt = await input.detachRun({
          operationId: `${input.operationId}:detach:${run.id}`,
          runId: run.id,
        })
        await confirmedControl(receipt)
      }),
    )
    return input.state()
  }
  return input.waitForIdle()
}

async function confirmedControl(receipt: ControlReceipt): Promise<void> {
  await receipt.completion
  const { outcome } = receipt.acknowledgement
  if (outcome !== 'accepted' && outcome !== 'already-applied')
    throw new AppError('SHUTDOWN_UNCONFIRMED', `The runner did not confirm ${receipt.control}.`)
}
