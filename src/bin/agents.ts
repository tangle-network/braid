import { randomUUID } from 'node:crypto'
import type { AgentHost } from '../adapters/attention/commands.js'
import {
  configuredHosts,
  installed,
  localAgentHost,
  openTerminal,
} from '../adapters/attention/commands.js'
import { commandSource } from '../adapters/attention/command-source.js'
import { AgentQueueController } from '../app/agent-queue.js'
import type { AgentSource } from '../ports/agent-attention.js'
import { journalSource } from './attention-journal.js'
import type { CliOptions } from './args.js'

function sources(options: CliOptions, host: AgentHost): AgentSource[] {
  const result: AgentSource[] = []
  for (const place of [host, ...configuredHosts()]) {
    if (place.ssh || installed('fleet'))
      result.push(commandSource(place, 'fleet-lane', options.readOnly))
    if (place.ssh || installed('harness-sessions'))
      result.push(commandSource(place, 'native-session', options.readOnly))
  }
  for (const id of new Set(
    (process.env.BRAID_DISCOVERY_RUNS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )) {
    if (!/^[a-zA-Z0-9][\w.-]{0,199}$/u.test(id))
      throw new Error('BRAID_DISCOVERY_RUNS requires comma-separated run ids')
    const source = import('../adapters/attention/discovery-source.js').then((m) =>
      m.discoverySource(id, host.place, options.readOnly),
    )
    result.push({
      name: 'Discovery ' + id,
      read: async (signal) => (await source).read(signal),
      close: async () => (await source).close?.(),
    })
  }
  result.push(journalSource(options, host))
  return result
}

export async function runAgents(options: CliOptions, json: boolean): Promise<number> {
  const host = localAgentHost()
  const providers = sources(options, host)
  if (json) {
    const queue = new AgentQueueController(providers, () => {})
    try {
      await queue.refresh()
      const view = queue.view()
      process.stdout.write(JSON.stringify(view) + '\n')
      return view.unavailable.length > 0 ? 1 : 0
    } finally {
      await queue.close()
    }
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write('Agents needs a terminal. Use braid agents --json for a snapshot.\n')
    return 2
  }
  const [
    { TuiMainScreen },
    { ProcessTerminal },
    { AlternateScreenTerminal },
    { AgentQueueScreen },
    { createBraidTheme },
    { installTerminalOutputPolicy },
  ] = await Promise.all([
    import('@earendil-works/pi-tui/dist/tui-main-screen.js'),
    import('@earendil-works/pi-tui/dist/terminal.js'),
    import('../adapters/tui/alternate-screen-terminal.js'),
    import('../views/tui/agent-queue.js'),
    import('../views/tui/theme.js'),
    import('../views/tui/terminal-compatibility.js'),
  ])
  const terminal = options.inline ? new ProcessTerminal() : new AlternateScreenTerminal()
  const tui = new TuiMainScreen(terminal)
  const theme = createBraidTheme({
    colors: !options.noColor && process.env.NO_COLOR === undefined,
    highContrast: options.highContrast,
    reducedMotion: options.reducedMotion,
  })
  const restore = installTerminalOutputPolicy(terminal, !theme.terminalMetadata)
  let finish = () => {}
  const done = new Promise<void>((resolve) => {
    finish = resolve
  })
  const lifetime = new AbortController()
  let suspended = false
  let closed = false
  let exit = 0
  const queue = new AgentQueueController(providers, () => screen.setQueue(queue.view()))
  async function act(terminalAction: boolean, effect: () => Promise<string>): Promise<void> {
    if (terminalAction) {
      suspended = true
      tui.stop()
    }
    try {
      screen.notice(await effect())
    } catch (error) {
      screen.notice(error instanceof Error ? error.message : 'Action unavailable')
    } finally {
      if (!closed && terminalAction) {
        suspended = false
        tui.start()
        tui.setFocus(screen)
        tui.requestRender(true)
      }
      if (!closed) void queue.refresh()
    }
  }
  const screen = new AgentQueueScreen(theme, () => terminal.rows, {
    dispatch: (intent) => {
      if (options.readOnly && intent.kind !== 'open') {
        screen.notice('Read-only console')
        return
      }
      void act(intent.kind === 'open', () => queue.dispatch(intent))
    },
    operationId: () => 'braid-' + randomUUID(),
    redraw: () => {
      if (!closed && !suspended) tui.requestRender()
    },
    refresh: () => {
      void queue.refresh()
    },
    quit: finish,
    conversation: () => {
      void act(true, () =>
        openTerminal(
          host,
          process.execPath,
          [
            process.argv[1]!,
            '--workspace',
            options.workspace,
            ...(options.config ? ['--config', options.config] : []),
            ...(options.databaseKeyFile ? ['--database-key-file', options.databaseKeyFile] : []),
            ...(options.readOnly ? ['--read-only'] : []),
          ],
          lifetime.signal,
        ),
      )
    },
  })
  const interrupted = () => {
    if (!suspended) {
      exit = 130
      finish()
    }
  }
  const terminated = () => {
    exit = 143
    finish()
  }
  const hungUp = () => {
    exit = 129
    finish()
  }
  process.on('SIGINT', interrupted).on('SIGTERM', terminated).on('SIGHUP', hungUp)
  const timer = setInterval(() => {
    if (!suspended) void queue.refresh()
  }, 10_000)
  try {
    tui.addChild(screen)
    tui.setFocus(screen)
    tui.start()
    void queue.refresh()
    tui.renderNow(true)
    await done
    return exit
  } finally {
    closed = true
    lifetime.abort()
    clearInterval(timer)
    tui.stop()
    restore()
    process.off('SIGINT', interrupted).off('SIGTERM', terminated).off('SIGHUP', hungUp)
    await queue.close()
  }
}
