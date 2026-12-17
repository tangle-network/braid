import { EventEmitter, once } from 'node:events'
import xterm from '@xterm/headless'
import * as pty from 'node-pty'

/** Observe the actual cells after xterm consumes a PTY write. The test signal bounds a hung child. */
export function startTerminal(binary, workspace, environment, signal, args = []) {
  const cols = 100
  const rows = 32
  const emulator = new xterm.Terminal({ cols, rows, allowProposedApi: true })
  const started = performance.now()
  const child = pty.spawn(process.execPath, [binary, ...args], {
    cwd: workspace,
    env: environment,
    cols,
    rows,
  })
  const changes = new EventEmitter()
  let exit
  let frame = 0
  child.onExit((result) => {
    exit = result
    changes.emit('change')
  })
  child.onData((data) => {
    emulator.write(data, () => {
      frame += 1
      changes.emit('change')
    })
  })
  const screen = () => {
    const buffer = emulator.buffer.active
    return Array.from(
      { length: rows },
      (_, y) => buffer.getLine(buffer.viewportY + y)?.translateToString(true) ?? '',
    ).join('\n')
  }
  const waitFor = async (predicate, label) => {
    while (!predicate()) {
      if (exit !== undefined) throw new Error(`braid exited before ${label}\n${screen()}`)
      try {
        await once(changes, 'change', { signal })
      } catch (cause) {
        throw new Error(`still waiting for ${label}\n${screen()}`, { cause })
      }
    }
    return performance.now() - started
  }
  return {
    screen,
    waitFor,
    write: (data) => child.write(data),
    // Keep successive keys in different input turns. The caller checks the destination frame.
    async keys(...chunks) {
      for (const [index, data] of chunks.entries()) {
        const before = frame
        child.write(data)
        if (index + 1 < chunks.length) await waitFor(() => frame > before, 'the next input frame')
      }
    },
    async waitForExit() {
      await waitFor(() => exit !== undefined, 'process exit')
      return exit
    },
    close() {
      if (exit === undefined) child.kill()
      emulator.dispose()
    },
  }
}
