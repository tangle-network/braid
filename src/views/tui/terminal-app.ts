import type { Editor, TUI } from '@earendil-works/pi-tui'
import { commandItems, runnerCommandItems } from '../shared/command-registry.js'
import type { UiConnectionLifecycle } from '../shared/connection-lifecycle.js'
import type {
  BraidIntent,
  BraidUiController,
  UiDispatchResult,
  UiFrameTiming,
} from '../shared/intents.js'
import type { BraidViewModel } from '../shared/models.js'
import type { NativeInteractiveUiActions } from '../shared/native-interactive-actions.js'
import { sanitizeTitle } from '../shared/sanitize.js'
import { GuardedAutocompleteProvider } from './autocomplete-guard.js'
import type { TerminalConfigurationOptions } from './configuration-wizard-options.js'
import { DynamicAutocompleteProvider } from './dynamic-autocomplete.js'
import { type BraidKeymap, resolveKeymap } from './keyboard.js'
import { ModalCoordinator } from './modal-coordinator.js'
import { nativeSessionCompleter } from './native-session-completion.js'
import { TerminalCommandController } from './terminal-command-controller.js'
import { installTerminalOutputPolicy, keyboardCompatibility } from './terminal-compatibility.js'
import { TerminalDraftController } from './terminal-drafts.js'
import { TerminalInputController } from './terminal-input-controller.js'
import { TerminalInteractionController } from './terminal-interaction-controller.js'
import { TerminalOverlayController } from './terminal-overlays.js'
import { BraidShell } from './terminal-shell.js'
import type { BraidTheme } from './theme.js'

export interface BraidTerminalOptions {
  readonly controller: BraidUiController
  readonly tui: TUI
  readonly theme: BraidTheme
  readonly workspace: string
  readonly nextOperationId: () => string
  readonly keymap?: BraidKeymap
  readonly configuration?: TerminalConfigurationOptions
  readonly connectionLifecycle?: UiConnectionLifecycle
  readonly startupMessages?: readonly { readonly title: string; readonly reason: string }[]
  readonly onFrameTiming?: (timing: UiFrameTiming) => void
  readonly tuiStarted?: boolean
  readonly preinstalledOutputPolicyCleanup?: () => void
  readonly nativeInteractive?: NativeInteractiveUiActions
}

export class BraidTerminalApp {
  readonly #controller: BraidUiController
  readonly #tui: TUI
  readonly #theme: BraidTheme
  readonly #workspace: string
  readonly #nextOperationId: () => string
  readonly #shell: BraidShell
  readonly #drafts: TerminalDraftController
  readonly #commands: TerminalCommandController
  readonly #input: TerminalInputController
  readonly #interactions: TerminalInteractionController
  readonly #modals: ModalCoordinator
  readonly #overlays: TerminalOverlayController
  readonly #done: Promise<void>
  readonly #resolveDone: () => void
  readonly #unsubscribe: () => void
  #removeInputListener: (() => void) | undefined
  #stopped = false
  #lastInputAt = 0
  #started = false
  #suspended = false
  #openConfigurationOnStart = false
  readonly #restoreTerminalOutputPolicy: () => void
  readonly #tuiStarted: boolean

  constructor(options: BraidTerminalOptions) {
    this.#controller = options.controller
    this.#tui = options.tui
    this.#theme = options.theme
    this.#workspace = options.workspace
    this.#nextOperationId = options.nextOperationId
    this.#tuiStarted = options.tuiStarted ?? false
    if (options.preinstalledOutputPolicyCleanup !== undefined) {
      if (options.theme.terminalMetadata) options.preinstalledOutputPolicyCleanup()
      this.#restoreTerminalOutputPolicy = options.theme.terminalMetadata
        ? () => {}
        : options.preinstalledOutputPolicyCleanup
    } else {
      this.#restoreTerminalOutputPolicy = installTerminalOutputPolicy(
        options.tui.terminal,
        !options.theme.terminalMetadata,
      )
    }
    const keymapResolution = options.keymap
      ? { keymap: options.keymap, valid: true, diagnostics: Object.freeze([]) }
      : resolveKeymap()
    const keymapDiagnostic = keymapResolution.valid
      ? undefined
      : keymapResolution.diagnostics.join('; ')
    this.#openConfigurationOnStart = options.configuration?.openOnStart === true
    let resolveDone: () => void = () => {}
    this.#done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    this.#resolveDone = resolveDone

    const completeNativeSession = nativeSessionCompleter(() =>
      this.#controller.dispatch({
        type: 'headless-command',
        command: 'native_sessions',
        params: {},
      }),
    )
    const autocomplete = new GuardedAutocompleteProvider(
      new DynamicAutocompleteProvider({
        commands: () =>
          commandItems(
            {
              ...this.#controller.view().capabilities,
              ...(options.nativeInteractive === undefined
                ? {}
                : {
                    'run.interactive': {
                      ...options.nativeInteractive.availability('start'),
                      source: 'runtime' as const,
                    },
                    'run.attach': {
                      ...options.nativeInteractive.availability('attach'),
                      source: 'runtime' as const,
                    },
                  }),
            },
            { availableOnly: true },
          )
            .map((item) => ({
              name: item.value,
              description: item.description ?? '',
              // `/new --session` lists the sessions the runner started itself.
              ...(item.value === 'new' ? { getArgumentCompletions: completeNativeSession } : {}),
            }))
            // The runner's own commands follow Braid's, each under the name the runner gave it.
            .concat(
              runnerCommandItems(this.#controller.view().runnerCommands ?? []).map((item) => ({
                name: item.label.slice(1),
                description: item.description ?? '',
              })),
            ),
        basePath: options.workspace,
      }),
    )
    this.#shell = new BraidShell(
      options.tui,
      options.theme,
      () => options.tui.terminal.rows,
      (text) => this.#submit(text),
      (text) => {
        autocomplete.inputChanged()
        this.#drafts.changed(text)
      },
    )
    this.#modals = new ModalCoordinator(options.tui, (visible) =>
      this.#shell.setModalVisible(visible),
    )
    this.#drafts = new TerminalDraftController({
      editor: this.#shell.editor,
      dispatch: (intent) => this.#dispatch(intent),
      nextOperationId: this.#nextOperationId,
      requestRender: () => this.#tui.requestRender(),
    })
    this.#overlays = new TerminalOverlayController({
      theme: options.theme,
      controller: options.controller,
      modals: this.#modals,
      editor: this.#shell.editor,
      nextOperationId: this.#nextOperationId,
      keyboardDiagnostic: () => keyboardCompatibility(options.tui.terminal).message,
      keymapDiagnostic: () => keymapDiagnostic,
      ...(options.configuration === undefined ? {} : { configuration: options.configuration }),
      ...(options.connectionLifecycle === undefined
        ? {}
        : { connectionLifecycle: options.connectionLifecycle }),
      ...(options.nativeInteractive === undefined
        ? {}
        : { nativeInteractive: options.nativeInteractive }),
      dispatchCommand: (command, args) => this.#commands.dispatchCommand(command, args),
      requestRender: () => this.#tui.requestRender(),
      columns: () => this.#tui.terminal.columns,
      rows: () => this.#tui.terminal.rows,
    })
    this.#interactions = new TerminalInteractionController({
      theme: this.#theme,
      modals: this.#modals,
      nextOperationId: this.#nextOperationId,
      dispatch: (intent) => this.#dispatch(intent),
      currentView: () => this.#controller.view(),
      isStopped: () => this.#stopped,
      requestRender: () => this.#tui.requestRender(),
      rows: () => this.#tui.terminal.rows,
      composerBusy: () => this.#composerBusy(),
      setDeferred: (notice) => {
        this.#shell.setDeferredInteraction(notice)
        this.#tui.requestRender()
      },
      openAutomation: (input) => this.#overlays.openAutomation(input),
    })
    this.#input = new TerminalInputController({
      tui: this.#tui,
      keymap: keymapResolution.keymap,
      controller: this.#controller,
      shell: this.#shell,
      drafts: this.#drafts,
      overlays: this.#overlays,
      modals: this.#modals,
      nextOperationId: this.#nextOperationId,
      dispatch: (intent) => this.#dispatch(intent),
      interactionOpen: () => this.#interactions.isOpen,
      openDeferredInteraction: () => this.#interactions.openDeferred(),
      stop: () => this.stop(),
      stateChanged: () => this.#render(this.#controller.view()),
    })
    this.#commands = new TerminalCommandController({
      controller: this.#controller,
      editor: this.#shell.editor,
      drafts: this.#drafts,
      overlays: this.#overlays,
      nextOperationId: this.#nextOperationId,
      dispatch: (intent, restoreText) => this.#dispatch(intent, restoreText),
      isStopped: () => this.#stopped,
      stop: () => this.stop(),
      composerMode: () => this.#input.composerMode,
      ...(options.nativeInteractive === undefined
        ? {}
        : { nativeInteractive: options.nativeInteractive }),
    })
    this.#shell.editor.setAutocompleteProvider(autocomplete)
    options.tui.addChild(this.#shell)
    // Startup notices restore the composer when the user closes them.
    this.#tui.setFocus(this.#shell.editor)
    this.#unsubscribe = this.#controller.subscribe((view) => this.#render(view), {
      delivery: 'frame',
      ...(options.onFrameTiming === undefined ? {} : { onFrameTiming: options.onFrameTiming }),
    })
    this.#render(this.#controller.view())
    if (keymapDiagnostic) {
      this.#overlays.openUnavailable('key mappings unavailable', keymapDiagnostic)
    }
    for (const message of options.startupMessages ?? [])
      this.#overlays.openUnavailable(message.title, message.reason)
  }

  get editor(): Editor {
    return this.#shell.editor
  }

  start(startupInput: readonly string[] = []): Promise<void> {
    if (this.#started) return this.#done
    this.#started = true
    this.#removeInputListener = this.#tui.addInputListener((data) => this.#handleInput(data))
    if (this.#theme.terminalMetadata)
      this.#tui.terminal.setTitle(sanitizeTitle(`Braid — ${this.#workspace}`))
    if (!this.#tuiStarted) this.#tui.start()
    if (this.#modals.hasOpen()) this.#modals.focusTop()
    else this.#tui.setFocus(this.#shell.editor)
    if (this.#controller.view().selectedSurface === 'graph' && !this.#modals.hasOpen())
      this.#overlays.openSurface('graph')
    if (this.#openConfigurationOnStart) {
      this.#openConfigurationOnStart = false
      this.#overlays.openConfiguration()
    }
    for (const data of startupInput) this.#replayInput(data)
    return this.#done
  }

  /** Release the local terminal while keeping application state and subscriptions alive. */
  suspend(): void {
    if (this.#stopped || !this.#started || this.#suspended) return
    this.#suspended = true
    this.#removeInputListener?.()
    this.#removeInputListener = undefined
    this.#tui.stop({ preserveScreen: true })
  }

  /**
   * Reclaim the local terminal and redraw the same Braid application state. `pendingInput` is what
   * the user typed while the terminal was handed back, such as the keys after Ctrl+]; Braid takes
   * it as typed.
   */
  resume(pendingInput: readonly string[] = []): void {
    if (this.#stopped || !this.#started || !this.#suspended) return
    this.#suspended = false
    this.#removeInputListener = this.#tui.addInputListener((data) => this.#handleInput(data))
    this.#tui.start()
    if (this.#modals.hasOpen()) this.#modals.focusTop()
    else this.#tui.setFocus(this.#shell.editor)
    this.#render(this.#controller.view())
    this.#tui.requestRender(true)
    for (const data of pendingInput) this.#replayInput(data)
  }

  stop(): void {
    if (this.#stopped) return
    this.#stopped = true
    this.#suspended = false
    this.#overlays.dispose()
    this.#interactions.dispose()
    this.#input.close()
    this.#drafts.close()
    this.#modals.closeAll()
    this.#removeInputListener?.()
    this.#removeInputListener = undefined
    this.#unsubscribe()
    this.#tui.stop()
    this.#restoreTerminalOutputPolicy()
    this.#resolveDone()
  }

  #render(view: BraidViewModel): void {
    this.#drafts.restore(view)
    this.#shell.setView(view, this.#input.quitArmed)
    this.#interactions.sync(view)
    this.#tui.requestRender()
  }

  /** A switch opening, another overlay in use, an unsent draft, or any key in the last 1.5 s. */
  #composerBusy(): boolean {
    if (this.#commands.switching || this.#tui.hasOverlay()) return true
    return this.#shell.editor.getText().length > 0 || Date.now() - this.#lastInputAt < 1_500
  }

  #submit(rawText: string): void {
    // A sent message is not a draft in progress, so an interaction may take focus at once.
    this.#lastInputAt = 0
    this.#commands.submit(rawText)
  }

  #handleInput(data: string): { consume?: boolean } | undefined {
    // Keystrokes, not onChange: restoring a saved draft also fires onChange without any typing. Any
    // key counts: LIVE-07's Ctrl+C for run B landed in a form that had just opened and denied bash.
    this.#lastInputAt = Date.now()
    return this.#input.handle(data)
  }

  #replayInput(data: string): void {
    if (this.#handleInput(data)?.consume) return
    if (!this.#modals.handleInput(data)) this.#shell.editor.handleInput(data)
    this.#tui.requestRender()
  }

  #dispatch(intent: BraidIntent, restoreText?: string): Promise<UiDispatchResult> {
    return this.#controller.dispatch(intent).then((result) => {
      if (this.#stopped) return result
      if (result.kind === 'unavailable') {
        this.#overlays.openUnavailable('Unavailable', result.reason)
        if (restoreText) this.#shell.editor.setText(restoreText)
      } else if (result.kind === 'error') {
        this.#overlays.openUnavailable(result.code, result.message)
        if (restoreText) this.#shell.editor.setText(restoreText)
      }
      this.#tui.requestRender()
      return result
    })
  }
}
