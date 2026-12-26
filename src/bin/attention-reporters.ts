import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  laneStateFor,
  laneStateKey,
  type ProgramStatusRecord,
  programStatusFor,
  programStatusKey,
} from '../views/shared/attention-reports.js'
import type { BraidUiController } from '../views/shared/intents.js'
import type { BraidViewModel } from '../views/shared/models.js'

/** Written beside the configuration file, so a supervisor that chose it knows where to read. */
export const LANE_STATE_FILE = 'braid-state.json'

export function laneStatePath(configPath: string): string {
  return join(dirname(configPath), LANE_STATE_FILE)
}

/**
 * Streamed text changes nothing a supervisor or the terminal is told, so views built for it alone
 * are this far apart. Any other event, a permission request or an end, is still reported at once.
 */
const STREAMED_REPORT_INTERVAL_MS = 1_000

/** What the terminal is told: a record, or that Braid's record is gone. */
export type ProgramStatusReport = ProgramStatusRecord | { readonly state: 'clear' }

export interface AttentionReporters {
  /**
   * Starts reporting to the terminal Braid draws on. `set` is the terminal's own Program Status
   * call: it sends a record only to a terminal that said it knows the protocol, removes it while
   * the terminal is stopped, as when a runner's own terminal holds the screen, and states it
   * again at the next start.
   */
  attachTerminal(set: (status: ProgramStatusReport) => void): void
  /** Writes the last state, removes Braid's record from the terminal and stops. */
  dispose(): Promise<void>
}

/**
 * Tells programs that cannot see the screen what Braid needs: a supervisor through the state
 * file, the terminal through its Program Status Protocol record. Both follow the view the
 * conversation list and the status line draw, so the three never disagree.
 */
export function reportAttention(options: {
  readonly controller: Pick<BraidUiController, 'view' | 'subscribe'>
  /** Absent when Braid has no configuration file to write beside. */
  readonly statePath?: string
  readonly now?: () => Date
}): AttentionReporters {
  const now = options.now ?? (() => new Date())
  const { statePath } = options
  const waitingSince = new Map<string, string>()
  let writtenKey: string | undefined
  let pending: string | undefined
  let writing: Promise<void> = Promise.resolve()
  let set: ((status: ProgramStatusReport) => void) | undefined
  let reportedKey: string | undefined
  let disposed = false

  const store = (path: string): void => {
    writing = writing.then(async () => {
      const content = pending
      if (content === undefined) return
      pending = undefined
      const temporary = `${path}.${process.pid}.tmp`
      try {
        await mkdir(dirname(path), { recursive: true })
        await writeFile(temporary, content, { mode: 0o600 })
        // A reader sees the old state or the new one, never part of either.
        await rename(temporary, path)
      } catch {
        // A supervisor that cannot be told must not stop the session; the next change tries again.
        writtenKey = undefined
      }
    })
  }

  const update = (view: BraidViewModel): void => {
    if (statePath !== undefined) {
      const at = now().toISOString()
      const state = laneStateFor(view, at, (key) => {
        const known = waitingSince.get(key)
        if (known !== undefined) return known
        waitingSince.clear()
        waitingSince.set(key, at)
        return at
      })
      if (state.attention === null) waitingSince.clear()
      const key = laneStateKey(state)
      if (key !== writtenKey) {
        writtenKey = key
        pending = `${JSON.stringify(state)}\n`
        store(statePath)
      }
    }
    if (set !== undefined) {
      const record = programStatusFor(view)
      const key = programStatusKey(record)
      if (key !== reportedKey) {
        reportedKey = key
        set(record)
      }
    }
  }

  const unsubscribe = options.controller.subscribe(
    (view) => {
      if (!disposed) update(view)
    },
    { delivery: 'frame', frameIntervalMs: STREAMED_REPORT_INTERVAL_MS },
  )
  update(options.controller.view())
  return {
    attachTerminal(next) {
      set = next
      reportedKey = undefined
      if (!disposed) update(options.controller.view())
    },
    async dispose() {
      if (disposed) return
      try {
        // The run that just ended is what a supervisor reads after Braid has left.
        update(options.controller.view())
      } catch {
        // A closed application keeps the last state already written.
      }
      disposed = true
      unsubscribe()
      if (set !== undefined && reportedKey !== undefined) set({ state: 'clear' })
      await writing
    },
  }
}
