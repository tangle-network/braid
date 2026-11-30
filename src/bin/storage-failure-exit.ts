import type { BraidApplication } from '../app/application.js'

/** EX_TEMPFAIL: the store refused a write and the process ended rather than stay latched. */
export const EXIT_STORAGE_FAILURE = 75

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
): StorageFailureExit {
  let failed = false
  const unsubscribe =
    environment.BRAID_EXIT_ON_STORAGE_FAILURE === '1'
      ? app.onStorageFailure(() => {
          failed = true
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
