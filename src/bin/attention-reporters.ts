import { mkdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  laneStateFor,
  laneStateKey,
  PROGRAM_STATUS_CLEAR,
  programStatusRecords,
  programStatusReports,
} from '../views/shared/attention-reports.js'
import type { BraidUiController } from '../views/shared/intents.js'
import type { BraidViewModel } from '../views/shared/models.js'

/** Written beside the configuration file, so a supervisor that chose it knows where to read. */
export const LANE_STATE_FILE = 'braid-state.json'

export function laneStatePath(configPath: string): string {
  return join(dirname(configPath), LANE_STATE_FILE)
}

export interface AttentionReporters {
  /** Starts reporting to the terminal Braid draws on. */
  attachTerminal(write: (report: string) => void): void
  /** A runner's own terminal takes the screen, and with it the terminal's records. */
  pause(): void
  /** Braid has the screen back and states its records again, over whatever the runner left. */
  resume(): void
  /** Writes the last state, removes Braid's records from the terminal and stops. */
  dispose(): Promise<void>
}

/**
 * Tells programs that cannot see the screen what Braid needs: a supervisor through the state
 * file, the terminal through Program Status Protocol reports. Both follow the view the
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
  let write: ((report: string) => void) | undefined
  let sent: ReadonlyMap<string, string> = new Map()
  let paused = false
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
    if (write !== undefined && !paused) {
      const next = programStatusReports(sent, programStatusRecords(view))
      sent = next.sent
      for (const report of next.reports) write(report)
    }
  }

  const unsubscribe = options.controller.subscribe((view) => {
    if (!disposed) update(view)
  })
  update(options.controller.view())
  return {
    attachTerminal(next) {
      write = next
      sent = new Map()
      if (!disposed) update(options.controller.view())
    },
    pause() {
      paused = true
    },
    resume() {
      paused = false
      sent = new Map()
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
      if (write !== undefined && sent.size > 0) write(PROGRAM_STATUS_CLEAR)
      await writing
    },
  }
}
