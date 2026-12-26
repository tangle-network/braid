import { resolve } from 'node:path'
import type { StartupPreview } from '../startup/preview-runtime.js'
import type { SetupCatalog } from '../startup/setup-catalog.js'
import type { CliOptions } from './args.js'
import { beginFirstRunBridge, isFirstRun } from './first-run-bridge.js'
import type { OpenedApplication } from './open-application.js'

// This module loads only what a first run's frame needs; the application modules load after it.
export async function runBraid(options: CliOptions): Promise<number> {
  const workspace = resolve(options.workspace)
  const previewRuntime =
    options.mode === 'tui' && !options.plain && process.stdin.isTTY && process.stdout.isTTY
      ? import('../startup/preview-runtime.js')
      : undefined
  // Start the Bridge while the setup frame loads. Discovery joins it before opening a session.
  const bridge = beginFirstRunBridge(options).catch(() => undefined)
  const style = {
    workspace,
    inline: options.inline,
    colors: !options.noColor && process.env.NO_COLOR === undefined,
    highContrast: options.highContrast,
    reducedMotion: options.reducedMotion,
    suppressMetadata:
      options.noColor || options.reducedMotion || process.env.NO_COLOR !== undefined,
  }
  let startupPreview: StartupPreview | undefined
  let opening: typeof import('./open-application.js')
  let catalog: SetupCatalog | undefined
  let opened: OpenedApplication
  try {
    // A first run has nothing saved to show, so its frame does not wait for the application
    // modules and the Bridge's catalog: 6.4 s at the median in a fresh Tangle Sandbox (0.3.31).
    if (previewRuntime !== undefined && isFirstRun(options)) {
      const { createStartupPreview } = await previewRuntime
      if (!options.profile && !options.runner && !options.model && !options.connection) {
        const { SetupCatalog } = await import('../startup/setup-catalog.js')
        catalog = await SetupCatalog.open()
      }
      startupPreview = createStartupPreview({
        ...style,
        setup: true,
        ...(catalog ? { catalog } : {}),
      })
    }
    opening = await import('./open-application.js')
    await bridge
    opened = await opening.openApplication(options, workspace, catalog)
  } catch (error) {
    startupPreview?.close()
    throw error
  }
  const active = {
    current: {
      app: opened.app,
      close: opened.close,
      ...(opened.pendingProfile ? { pendingProfile: opened.pendingProfile } : {}),
      ...(opened.connections === undefined ? {} : { connections: opened.connections }),
      ...(opened.nativeInteractive === undefined
        ? {}
        : { nativeInteractive: opened.nativeInteractive }),
    },
  }
  try {
    if (startupPreview === undefined && previewRuntime !== undefined) {
      const { createStartupPreview } = await previewRuntime
      startupPreview = createStartupPreview({ ...style, state: opened.app.state() })
    }
    const { runInterface } = await import('./interface-runner.js')
    return await runInterface({
      options,
      workspace,
      active,
      ...(opened.setup === undefined ? {} : { setup: opened.setup }),
      ...(opened.startupOptions === undefined ? {} : { startupOptions: opened.startupOptions }),
      ...(opened.profileConnectionOptions === undefined
        ? {}
        : { profileConnectionOptions: opened.profileConnectionOptions }),
      ...(startupPreview === undefined ? {} : { startupPreview }),
      openConfiguredApplication: opening.openConfiguredApplication,
    })
  } finally {
    startupPreview?.close()
    // A latched store already recorded its failure; closing it must not replace that exit.
    await active.current.close().catch((error: unknown) => {
      if (active.current.app.storageFailure() === undefined) throw error
    })
  }
}
