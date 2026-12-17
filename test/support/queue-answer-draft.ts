import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import * as pty from 'node-pty'

/** Exercise the built queue in its own terminal against the test's live Runtime supervisor. */
export async function queueDraftHidden(
  runId: string,
  runtimeDir: string,
  home: string,
): Promise<boolean> {
  const child = pty.spawn(
    process.execPath,
    [resolve('dist/bin/braid.js'), 'agents', '--no-color'],
    {
      cwd: home,
      cols: 110,
      rows: 28,
      name: 'xterm-256color',
      env: {
        HOME: home,
        PATH: dirname(process.execPath),
        TERM: 'xterm-256color',
        XDG_RUNTIME_DIR: runtimeDir,
        BRAID_DISCOVERY_RUNS: runId,
      },
    },
  )
  let output = ''
  let exited = false
  child.onData((chunk) => {
    output = (output + chunk).slice(-32_768)
  })
  child.onExit(() => {
    exited = true
  })
  async function until(matches: (s: string) => boolean) {
    const end = Date.now() + 10_000
    while (!matches(output)) {
      if (exited || Date.now() >= end)
        throw new Error('Queue did not reach the expected fixture screen')
      await delay(20)
    }
  }
  function write(value: string) {
    output = ''
    child.write(value)
  }
  function paste(value: string) {
    write('\x1b[200~' + value + '\x1b[201~')
  }
  try {
    await until((s) => s.includes('Agents'))
    write('/')
    await until((s) => s.includes('Find agent'))
    paste('Surveyor')
    await until((s) => s.includes('Steer'))
    write('\r')
    await until((s) => s.includes('a steer'))
    write('a')
    await until((s) => s.includes('Enter steers'))
    const marker = 'ordinary-draft'
    paste(marker)
    await until((s) => s.includes(marker) || s.includes('••••'))
    if (output.includes(marker)) return false
    write('\x1b')
    await until((s) => s.includes('a steer'))
    write('a')
    await until((s) => s.includes('Enter steers'))
    paste('password=ordinary-example')
    await until((s) => s.includes('••••'))
    write('\r')
    await until((s) => s.includes('Message withheld'))
    return true
  } finally {
    if (!exited) child.kill()
  }
}
