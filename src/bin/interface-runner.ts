import { profileTrustDispatch } from './production-profile-review.js'
import { randomUUID } from 'node:crypto'
import { AlternateScreenTerminal } from '../adapters/tui/alternate-screen-terminal.js'
import type { ProfileConnectionDispatchOptions } from '../adapters/tui/profile-connection-dispatch.js'
import { ConnectionRegistry } from '../app/connections.js'
import type { ProductionCompositionConfig } from '../app/production-composition.js'
import type { StartupPreview } from '../startup/preview-runtime.js'
import {
  BraidTerminalApp,
  createApplicationUiController,
  createBraidTheme,
  ProcessTerminal,
  TuiMainScreen,
} from '../startup/terminal-runtime.js'
import { runRpc } from '../views/headless/rpc.js'
import { type CommandName, commandIntent } from '../views/shared/command-registry.js'
import type { BraidIntent } from '../views/shared/intents.js'
import type { CliOptions } from './args.js'
import { type AttentionReporters, laneStatePath, reportAttention } from './attention-reporters.js'
import { holdConsoleWhileRendering } from './console-hold.js'
import { watchDetachedTerminalRuns } from './detached-terminal-watch.js'
import { createInterfaceSignalLifecycle } from './interface-signal-lifecycle.js'
import { recordInterfaceState } from './interface-state-recorder.js'
import { EXIT_STORAGE_FAILURE, watchStorageFailure } from './storage-failure-exit.js'
import { createNativeInteractiveUiActions } from './native-interactive-actions.js'
import { runPlain, startupTargetError } from './plain.js'
import { ProductionConnectionActions } from './production-connection-actions.js'
import { productionConfigPath } from './production-key-path.js'
import type { ProductionStartupSetup } from './production-setup.js'
import { createProductionSetupEditor } from './production-setup-editor.js'
import type { ProductionApplicationSlot } from './production-setup-transition.js'
import type { ProductionStartupLoadOptions } from './production-startup.js'

interface InterfaceRunnerInput {
  readonly options: CliOptions
  readonly workspace: string
  readonly active: ProductionApplicationSlot
  readonly setup?: ProductionStartupSetup
  readonly startupOptions?: ProductionStartupLoadOptions
  readonly profileConnectionOptions?: ProfileConnectionDispatchOptions
  readonly startupPreview?: StartupPreview
  readonly openConfiguredApplication: (
    options: ProductionStartupLoadOptions,
    production: ProductionCompositionConfig,
  ) => Promise<import('./production-setup-transition.js').ProductionApplicationHandle>
}

export async function runInterface(input: InterfaceRunnerInput): Promise<number> {
  const reports: { current?: AttentionReporters } = {}
  try {
    return await runReportedInterface(input, reports)
  } finally {
    // After the interface has settled, so the state a supervisor reads is the one Braid left.
    await reports.current?.dispose()
  }
}

async function runReportedInterface(
  input: InterfaceRunnerInput,
  reports: { current?: AttentionReporters },
): Promise<number> {
  const { options, workspace, active, setup, startupOptions } = input
  const fallbackCatalog = new ConnectionRegistry(
    setup?.connections ?? input.profileConnectionOptions?.connections ?? [],
  )
  const currentCatalog = (): ConnectionRegistry => active.current.connections ?? fallbackCatalog
  const productionConnections =
    startupOptions === undefined
      ? undefined
      : new ProductionConnectionActions({
          currentApp: () => active.current.app,
          currentCatalog,
          configPath:
            setup?.configPath ?? productionConfigPath(workspace, startupOptions.configPath),
          startupOptions,
          ...(input.profileConnectionOptions?.productionConnection === undefined
            ? {}
            : {
                productionConnection: input.profileConnectionOptions.productionConnection,
              }),
        })
  const profileConnectionOptions: ProfileConnectionDispatchOptions = {
    ...profileTrustDispatch({
      startupOptions,
      readOnly: options.readOnly,
      active,
      currentCatalog,
      open: input.openConfiguredApplication,
      replace: (app) => controller.replaceApplication(app, workspace),
    }),
    ...(input.profileConnectionOptions ?? {}),
    ...(productionConnections === undefined
      ? {}
      : {
          connectionCatalog: () => currentCatalog().list(),
          connectionActionsFor: () => productionConnections,
        }),
  }
  const controller = createApplicationUiController(
    active.current.app,
    {
      color:
        options.plain || options.noColor || process.env.NO_COLOR !== undefined
          ? 'none'
          : 'truecolor',
      highContrast: options.highContrast,
      reducedMotion: options.reducedMotion,
    },
    options.uiFixture,
    profileConnectionOptions,
  )
  // A supervisor reads the state beside the configuration it started Braid with.
  const stateConfig =
    setup?.configPath ??
    (startupOptions !== undefined || options.config !== undefined
      ? productionConfigPath(workspace, startupOptions?.configPath ?? options.config)
      : undefined)
  const attention = reportAttention({
    controller,
    ...(stateConfig === undefined ? {} : { statePath: laneStatePath(stateConfig) }),
  })
  reports.current = attention

  let operation = 0
  const nextOperationId = options.fixture
    ? () => `op-terminal-${String(++operation).padStart(6, '0')}`
    : () => `op-${randomUUID()}`
  // Opening records a selection; a read-only viewer shows the conversation without recording it.
  const commands: Array<[CommandName, string | undefined]> = options.readOnly
    ? []
    : [['open', options.conversation]]
  if (options.readOnly && options.conversation !== undefined)
    active.current.app.viewConversation(options.conversation)
  // Production selections are already resolved before application construction.
  if (options.fixture)
    for (const command of ['profile', 'connection', 'runner', 'model', 'effort'] as const)
      commands.push([command, options[command]])
  const initialIntents: BraidIntent[] = []
  for (const [command, value] of commands)
    if (value) initialIntents.push(commandIntent(command, [value], nextOperationId()))
  if (options.remoteEndpointEnv !== undefined)
    initialIntents.push(commandIntent('graph', ['--remote-env', options.remoteEndpointEnv]))
  if (options.prompt !== undefined)
    initialIntents.push({
      type: 'send',
      operationId: nextOperationId(),
      text: options.prompt,
      ...(options.conversation === undefined ? {} : { conversationId: options.conversation }),
    })
  const dispatchInitialIntents = async (): Promise<void> => {
    for (const intent of initialIntents.splice(0)) {
      const result = startupTargetError(controller, intent) ?? (await controller.dispatch(intent))
      if (result.kind !== 'accepted')
        throw new Error(result.kind === 'unavailable' ? result.reason : result.message)
    }
  }

  if (options.mode === 'rpc') {
    const exitCode = await runRpc(controller, process.stdin, process.stdout)
    if (options.recordState) await recordInterfaceState(options.recordState, controller)
    return exitCode
  }

  if (options.plain) {
    const exitCode = await runPlain(controller, workspace, process.stdin, process.stdout, {
      initialIntents,
    })
    if (options.recordState) await recordInterfaceState(options.recordState, controller)
    return exitCode
  }

  const initialized = await controller.initialize(workspace)
  if (initialized.kind !== 'accepted') {
    process.stderr.write(
      `${initialized.kind === 'unavailable' ? initialized.reason : initialized.message}\n`,
    )
    return 2
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write('Interactive mode requires a terminal; use `braid rpc` for JSONL.\n')
    return 2
  }

  const setupEditor =
    startupOptions === undefined
      ? undefined
      : await createProductionSetupEditor({
          workspace,
          startupOptions,
          ...(setup === undefined ? {} : { setup }),
          ...(input.profileConnectionOptions?.profiles === undefined
            ? {}
            : { profiles: input.profileConnectionOptions.profiles }),
          active,
          controller,
          currentCatalog,
          validateOnSend: options.prompt !== undefined,
          ...(options.reauthenticate ? { reauthenticate: true, onCancel: () => view.stop() } : {}),
          openApplication: input.openConfiguredApplication,
        })
  const configuration =
    setupEditor === undefined
      ? undefined
      : {
          ...setupEditor,
          openOnStart: options.remoteEndpointEnv === undefined && setupEditor.openOnStart === true,
          onCommit: async (...args: Parameters<typeof setupEditor.onCommit>) => {
            await setupEditor.onCommit(...args)
            await dispatchInitialIntents()
          },
        }
  const tui =
    input.startupPreview?.tui ??
    new TuiMainScreen(options.inline ? new ProcessTerminal() : new AlternateScreenTerminal())
  const colors = !options.noColor && process.env.NO_COLOR === undefined
  const startupMessages: Array<{ readonly title: string; readonly reason: string }> = []
  const profileReview = active.current.pendingProfile && active.current.app.sendRefusal()
  if (profileReview)
    startupMessages.push({ title: 'Profile approval required', reason: profileReview })
  if ((setup === undefined && !options.reauthenticate) || options.prompt === undefined) {
    try {
      await dispatchInitialIntents()
    } catch (error) {
      startupMessages.push({
        title: 'startup option',
        reason: error instanceof Error ? error.message : 'Startup command failed',
      })
    }
  }
  const nativeLifecycle: {
    view?: BraidTerminalApp
    signals?: ReturnType<typeof createInterfaceSignalLifecycle>
  } = {}
  const nativeInteractive = createNativeInteractiveUiActions({
    current: () => active.current,
    terminal: tui.terminal,
    signals: () => {
      if (nativeLifecycle.signals === undefined)
        throw new Error('Terminal signal ownership is not initialized')
      return nativeLifecycle.signals
    },
    suspend: () => nativeLifecycle.view?.suspend(),
    resume: (input) => nativeLifecycle.view?.resume(input),
    nextOperationId,
    holderId: `braid-terminal-${randomUUID()}`,
  })
  const view = new BraidTerminalApp({
    controller,
    tui,
    theme: createBraidTheme({
      colors,
      highContrast: options.highContrast,
      reducedMotion: options.reducedMotion,
    }),
    workspace,
    nextOperationId,
    ...(configuration === undefined ? {} : { configuration }),
    ...(productionConnections === undefined ? {} : { connectionLifecycle: productionConnections }),
    startupMessages,
    tuiStarted: input.startupPreview !== undefined,
    ...(input.startupPreview?.outputPolicyCleanup === undefined
      ? {}
      : { preinstalledOutputPolicyCleanup: input.startupPreview.outputPolicyCleanup }),
    nativeInteractive,
  })
  nativeLifecycle.view = view
  const signals = createInterfaceSignalLifecycle({
    controller,
    view,
    application: active.current.app,
    nextOperationId,
    ...(options.recordState === undefined ? {} : { recordState: options.recordState }),
    ...(input.startupPreview === undefined ? {} : { startupPreview: input.startupPreview }),
  })
  nativeLifecycle.signals = signals
  // The terminal sends the record only when it may: to a terminal that knows the protocol, and
  // never when Braid keeps metadata off the terminal (no color, reduced motion).
  attention.attachTerminal((status) => tui.terminal.setProgramStatus(status))
  const storageExit = watchStorageFailure(active.current.app, () => view.stop())
  // A terminal session left with Ctrl+] is still journaled while this process holds it.
  const detachedTerminals = watchDetachedTerminalRuns({
    current: () => active.current,
    onReplaced: (listener) => {
      active.onReplaced = listener
      return () => {
        active.onReplaced = undefined
      }
    },
  })
  const restoreConsole = holdConsoleWhileRendering()
  try {
    if (!signals.interrupted()) {
      const startupInput = input.startupPreview?.adopt().input ?? []
      if (configuration?.openOnStart === true) setupEditor?.reviewShown()
      await view.start(startupInput)
      // A latched store never settles its run, so waiting for idle would keep the process alive.
      if (!storageExit.failed()) await active.current.app.waitForIdle()
    }
  } finally {
    setupEditor?.close()
    storageExit.dispose()
    await detachedTerminals.dispose()
    await signals.settle()
    signals.dispose()
    view.stop()
    restoreConsole()
  }
  if (options.recordState) await recordInterfaceState(options.recordState, controller)
  if (storageExit.failed()) {
    process.stderr.write(storageExit.line())
    return EXIT_STORAGE_FAILURE
  }
  return signals.exitCode()
}
