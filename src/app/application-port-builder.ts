import type { RunAdmissionReceipt } from '../domain/receipts.js'
import type { Clock } from '../ports/clock.js'
import type { ExecutionPort } from '../ports/execution.js'
import type { IdSource } from '../ports/ids.js'
import type {
  AdmissionPort,
  AsyncAdmissionPort,
  ControlPort,
  EffectReader,
  ExecutionRunPort,
  IngestionPort,
  JournalWriter,
  NativeContinuationPort,
  QueuePort,
  ReplayPort,
  RestartPort,
  RuntimeEventEnvelopeLike,
  RuntimeEventIngestionResult,
  RuntimeIngestionAccess,
  StateReader,
  StatusPort,
} from './application-ports.js'
import type { SendInput, SendReceipt } from './application-types.js'
import type { SerializedEffectCoordinator } from './effect-coordinator.js'
import type { RunExecutionSnapshot } from './run-execution-snapshot.js'
import { ingestRuntimeEvent } from './run-ingestion.js'
import type { RunLedger } from './run-ledger.js'
import { reconnectRun } from './run-replay.js'
import { ApplicationStreamSanitizer } from './run-stream-sanitizer.js'

export interface PortViews {
  readonly state: StateReader
  readonly journal: JournalWriter
  readonly restart: RestartPort
  readonly queue: QueuePort
  readonly control: ControlPort
  readonly ingestion: IngestionPort & RuntimeIngestionAccess
  readonly replay: ReplayPort
  readonly status: StatusPort
  readonly executionRun: ExecutionRunPort
  readonly admission: AdmissionPort
  readonly asyncAdmission: AsyncAdmissionPort
  readonly nativeContinuation: NativeContinuationPort
}

export interface PortBuilderInput {
  readonly state: StateReader
  readonly journal: JournalWriter
  readonly execution: ExecutionPort
  readonly ledger: RunLedger
  readonly effects: SerializedEffectCoordinator
  readonly clock: Clock
  readonly ids: IdSource
  readonly flush: () => Promise<void>
  readonly nextStateChange: (signal: AbortSignal) => Promise<void>
  readonly storageFailure: () => unknown
  readonly executeControl: (
    input: import('./application-ports.js').ControlEffectRequest,
    options?: import('./application-ports.js').ControlDispatchOptions,
  ) => Promise<import('../ports/execution.js').ControlAcknowledgement>
  readonly admitPersistedSend: (operationId: string, digest: string) => SendReceipt | undefined
  readonly fingerprint: AdmissionPort['fingerprint']
  readonly controlFingerprint: AdmissionPort['fingerprint'] | undefined
  readonly startRun: (
    context: ExecutionRunPort,
    input: RunExecutionSnapshot,
    admission: RunAdmissionReceipt,
    abort: AbortController,
    requestDigest: string,
  ) => Promise<unknown>
  readonly send: (input: SendInput) => SendReceipt
  readonly afterRuntimeEvent?: (
    envelope: RuntimeEventEnvelopeLike,
    result: RuntimeEventIngestionResult,
  ) => void
}

export function buildPortViews(input: PortBuilderInput): PortViews {
  const streamSanitizer = new ApplicationStreamSanitizer()
  const restart: RestartPort = {
    ...input.state,
    ...input.journal,
    execution: input.execution,
  }
  const queue: QueuePort = { ...input.state, ...input.journal, ledger: input.ledger }
  const currentEffect: EffectReader['currentEffect'] = (operationId) =>
    input.effects.current(operationId)
  const control: ControlPort = {
    fingerprint: input.controlFingerprint ?? input.fingerprint,
    canRestoreReasonFingerprint: input.controlFingerprint !== undefined,
    ...input.state,
    ...input.journal,
    execution: input.execution,
    ledger: input.ledger,
    streamSanitizer,
    executeControl: input.executeControl,
    currentEffect,
  }
  const ingestionContext: IngestionPort = {
    ...input.state,
    ...input.journal,
    ledger: input.ledger,
    streamSanitizer,
  }
  const ingest = (
    envelope: RuntimeEventEnvelopeLike,
  ): RuntimeEventIngestionResult | Promise<RuntimeEventIngestionResult> => {
    const result = ingestRuntimeEvent(ingestionContext, envelope)
    if (isPromiseLike(result))
      return result.then((settled) => {
        input.afterRuntimeEvent?.(envelope, settled)
        return settled
      })
    input.afterRuntimeEvent?.(envelope, result)
    return result
  }
  const ingestion: IngestionPort & RuntimeIngestionAccess = {
    ...ingestionContext,
    ingestRuntimeEvent: ingest,
  }
  const replay: ReplayPort = {
    ...input.state,
    ...input.journal,
    execution: input.execution,
    ledger: input.ledger,
    streamSanitizer,
    ingestRuntimeEvent: ingestion.ingestRuntimeEvent,
    executeControl: input.executeControl,
    currentEffect,
  }
  const status: StatusPort = {
    ...input.state,
    ledger: input.ledger,
    nextStateChange: input.nextStateChange,
  }
  const executionRun: ExecutionRunPort = {
    ...input.state,
    ...input.journal,
    flush: input.flush,
    storageFailure: input.storageFailure,
    clock: input.clock,
    execution: input.execution,
    ledger: input.ledger,
    streamSanitizer,
    ingestRuntimeEvent: ingestion.ingestRuntimeEvent,
    executeControl: input.executeControl,
    currentEffect,
    reconnectRun: (request) => reconnectRun(replay, request),
    send: input.send,
  }
  const admission: AdmissionPort = {
    ...input.state,
    ...input.journal,
    clock: input.clock,
    ids: input.ids,
    execution: input.execution,
    ledger: input.ledger,
    admitPersistedSend: input.admitPersistedSend,
    fingerprint: input.fingerprint,
    startRun: (runInput, receipt, abort, requestDigest) =>
      input.startRun(executionRun, runInput, receipt, abort, requestDigest),
  }
  return {
    state: input.state,
    journal: input.journal,
    restart,
    queue,
    control,
    ingestion,
    replay,
    status,
    executionRun,
    admission,
    asyncAdmission: { ...admission, flush: input.flush },
    nativeContinuation: { ...input.state, execution: input.execution, send: input.send },
  }
}

function isPromiseLike(
  value: RuntimeEventIngestionResult | Promise<RuntimeEventIngestionResult>,
): value is Promise<RuntimeEventIngestionResult> {
  return 'then' in value
}
