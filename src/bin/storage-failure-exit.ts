import type { BraidApplication } from '../app/application.js'

/** EX_TEMPFAIL: the store refused a write and the process ended rather than stay latched. */
export const EXIT_STORAGE_FAILURE = 75

/** The process effects a latch has, so a test can observe them without changing its own runner. */
export interface StorageFailureProcess {
  setExitCode(code: number): void
  /** Keeps later rejections of the latched store from crashing the process with exit 1. */
  ignoreRejections(): void
  /** Exits with the code after `ms` if the process is still alive; never keeps it alive itself. */
  exitAfter(code: number, ms: number): void
}

const PROCESS: StorageFailureProcess = {
  setExitCode: (code) => {
    process.exitCode = code
  },
  ignoreRejections: () => {
    process.on('unhandledRejection', () => {})
  },
  exitAfter: (code, ms) => {
    setTimeout(() => process.exit(code), ms).unref()
  },
}

/** How long a latched process may take to close before it exits anyway. */
export const STORAGE_FAILURE_EXIT_MS = 30_000

export interface StorageFailureExit {
  /** Whether the store latched while this watch was on. */
  failed(): boolean
  /** The one line the process prints as it ends: the refusal, and where its full record is. */
  line(): string
  dispose(): void
}

/**
 * With `BRAID_EXIT_ON_STORAGE_FAILURE=1` (a fleet lane sets it), a storage failure ends the
 * interface instead of leaving a read-only process that still shows a run working: three fleet
 * lanes froze that way on 2026-11-29 and nothing could steer or stop them. The process exits with
 * `EXIT_STORAGE_FAILURE` after recording state, so a supervisor can restart it or end the lane
 * with the reason. Without the variable a person's session keeps the read-only view.
 */
export function watchStorageFailure(
  app: Pick<BraidApplication, 'onStorageFailure' | 'storageFailureDiagnostic'>,
  stop: () => void,
  environment: NodeJS.ProcessEnv = process.env,
  host: StorageFailureProcess = PROCESS,
): StorageFailureExit {
  let failed = false
  const unsubscribe =
    environment.BRAID_EXIT_ON_STORAGE_FAILURE === '1'
      ? app.onStorageFailure(() => {
          failed = true
          // The latched journal rejects its queued writes as the app closes. Unhandled, one ended
          // the process with exit 1 before 75 could (2026-11-30, a real lane): they are the
          // failure already recorded, so the exit stays 75 and a hung close still ends.
          host.setExitCode(EXIT_STORAGE_FAILURE)
          host.ignoreRejections()
          host.exitAfter(EXIT_STORAGE_FAILURE, STORAGE_FAILURE_EXIT_MS)
          stop()
        })
      : () => {}
  return {
    failed: () => failed,
    line: () => {
      const diagnostic = app.storageFailureDiagnostic()
      const cause = diagnostic?.causes[0]
      const said = [diagnostic?.message ?? 'Storage failure', cause?.message]
        .filter((part) => part !== undefined)
        .join(': ')
      return (
        `braid: storage failure: ${said}; the store keeps every committed event, and its ` +
        `full record is <store>.storage-failure.json; exiting ${EXIT_STORAGE_FAILURE}\n`
      )
    },
    dispose: unsubscribe,
  }
}
