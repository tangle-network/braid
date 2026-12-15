import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { TuiMainScreen } from '@earendil-works/pi-tui'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { MemoryCredentialStore } from '../src/adapters/credentials/memory.js'
import { createApplicationUiController } from '../src/adapters/tui/application-ui-controller.js'
import { ConnectionRegistry } from '../src/app/connections.js'
import type { ProductionCompositionConfig } from '../src/app/production-composition.js'
import { createProfileRecord } from '../src/app/profiles.js'
import {
  activateProductionConnection,
  openProductionApplication,
  productionConfigForSelection,
} from '../src/bin/production-application.js'
import { prepareProductionSelection } from '../src/bin/production-setup-credentials.js'
import {
  loadProductionProfileCatalog,
  tangleConnection,
} from '../src/bin/production-setup-discovery.js'
import { createProductionSetupEditor } from '../src/bin/production-setup-editor.js'
import { saveProductionStartupSelection } from '../src/bin/production-setup-persistence.js'
import type { ProductionApplicationSlot } from '../src/bin/production-setup-transition.js'
import {
  loadProductionStartup,
  type ProductionStartupLoadOptions,
} from '../src/bin/production-startup.js'
import type { ConnectionRecord } from '../src/domain/entities.js'
import { BraidTerminalApp } from '../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../src/views/tui/theme.js'
import { FakeTangleRetainedSandbox } from './support/tangle-retained-sandbox.js'
import { VirtualTerminal } from './support/virtual-terminal.js'

// The refusal OpenCode's keyless route answers once its free quota is spent, as a sandbox relays it.
const FREE_QUOTA_REFUSAL =
  'Free usage exceeded, subscribe to Go; the provider asked opencode to wait 3942 s before retrying, reset at 2026-12-15T01:32:26.713Z'

async function waitFor(predicate: () => boolean, detail: () => string): Promise<void> {
  const deadline = performance.now() + 10_000
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`Free quota proof timed out: ${detail()}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

test('a configured user whose keyless route ran out of free quota reaches coding-agent on Tangle Sandbox (SDK double, not live Tangle)', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'braid-free-quota-path-'))
  const workspace = join(root, 'workspace')
  await mkdir(workspace, { mode: 0o700 })
  const configPath = join(root, 'config.json')
  const statePath = join(root, 'braid.db')
  const sandbox = new FakeTangleRetainedSandbox()
  // The keyless route a first run preselects, saved as the configured profile. After a restart the
  // catalog holds this profile and none of the bundled Tangle ones.
  const keyless = createProfileRecord(
    { kind: 'inline', reference: 'test:keyless', label: 'keyless', writable: false, trusted: true },
    defineAgentProfile({
      name: 'keyless-opencode',
      harness: 'opencode',
      model: { default: 'opencode/big-pickle', provider: 'opencode' },
    }),
  )
  // Retained, so the run takes the dispatch path the SDK double serves.
  const sandboxDefaults = tangleConnection('tangle-sandbox', '2026-12-15T00:00:00.000Z')
  const connection: ConnectionRecord = {
    ...sandboxDefaults,
    providerOptions: {
      ...sandboxDefaults.providerOptions,
      lifecycle: 'retained',
      idleTtlSeconds: 1800,
    },
  }
  const fetcher: typeof fetch = async () => {
    throw new Error('This proof must not call an external provider')
  }
  const prepared = await prepareProductionSelection(
    { workspace, configPath, credentialStore: new MemoryCredentialStore(), fetch: fetcher },
    {
      profile: keyless,
      connection,
      profileDigest: keyless.digest,
      connectionDigest: new ConnectionRegistry([connection]).select({
        connectionId: connection.id,
      }).digest,
    },
    configPath,
    new TextEncoder().encode('free-quota-secret-canary'),
  )
  await saveProductionStartupSelection(configPath, prepared.selection)
  await prepared.commit()
  const startupOptions = prepared.startupOptions
  const openApplication = (
    selectedOptions: ProductionStartupLoadOptions,
    production: ProductionCompositionConfig,
  ) =>
    openProductionApplication({
      workspace,
      statePath,
      startupOptions: selectedOptions,
      production: {
        ...production,
        connectionOptions: { ...production.connectionOptions, sandboxClient: sandbox.client() },
      },
    })
  const production = productionConfigForSelection(prepared.selection, startupOptions)
  const active: ProductionApplicationSlot = {
    current: await openApplication(startupOptions, production),
  }
  await activateProductionConnection(active.current.app, connection.id, [
    prepared.selection.connection,
  ])
  const controller = createApplicationUiController(active.current.app)
  const configuration = await createProductionSetupEditor({
    workspace,
    startupOptions,
    active,
    controller,
    // What a configured start hands setup (braid-runtime): the catalog for the saved selection.
    profiles: await loadProductionProfileCatalog(startupOptions, production, connection.id),
    currentCatalog: () => {
      assert.ok(active.current.connections)
      return active.current.connections
    },
    openApplication,
  })
  const terminal = new VirtualTerminal(120, 40)
  let operation = 0
  const view = new BraidTerminalApp({
    controller,
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme({ colors: false, highContrast: true, reducedMotion: true }),
    workspace,
    configuration,
    nextOperationId: () => `operation-free-quota-${++operation}`,
  })
  const done = view.start()
  const screen = () =>
    terminal
      .getViewport()
      .map((line) => line.trimEnd())
      .join('\n')
  const flat = () => screen().replace(/\s+/gu, ' ')
  // Wrapped lines may split a phrase anywhere, so prose checks read the screen without spaces.
  const compact = () => screen().replace(/\s+/gu, '')
  const expectScreen = (pattern: RegExp) => waitFor(() => pattern.test(flat()), screen)
  const input = async (...keys: string[]) => {
    for (const key of keys) {
      terminal.sendInput(key)
      await terminal.waitForRender()
    }
  }
  try {
    await terminal.waitForRender()
    await input('FREE_QUOTA_TASK', '\r')
    await waitFor(
      () => sandbox.dispatches.length === 1,
      () => JSON.stringify(controller.state()),
    )
    const dispatch = sandbox.dispatches[0]
    assert.ok(dispatch)
    sandbox.fail(dispatch.executionId, FREE_QUOTA_REFUSAL)
    await active.current.app.waitForIdle()
    await waitFor(() => /Freeusageexceeded/u.test(compact()), screen)
    // The refusal names OpenCode's subscription; the transcript adds the step to the Tangle account.
    await waitFor(
      () => /Ctrl\+K→Setup,choosecoding-agent,thenTangleSandbox/u.test(compact()),
      screen,
    )
    assert.match(compact(), /https:\/\/sandbox\.tangle\.tools\//u)
    const refusedScreen = screen()

    await input('\u000b')
    await expectScreen(/Setup/u)
    await input('\u001b[B', '\r')
    await expectScreen(/choose an AgentProfile/u)
    assert.match(flat(), /coding-agent/u, 'setup offers the bundled Tangle profile after a restart')
    await input('coding-agent', '\r')
    await expectScreen(/choose a connection/u)
    await input('Tangle Sandbox', '\r')
    await expectScreen(/workspace · cloud sandbox/u)
    await input('\r', '\r', '\r')
    await expectScreen(/review and/u)
    assert.match(flat(), /coding-agent · OpenCode · glm-5\.3 · Tangle Sandbox/u)
    assert.doesNotMatch(screen(), /free-quota-secret-canary/u)
    await input('\r')
    await expectScreen(/selection applied/u)
    const saved = await loadProductionStartup(startupOptions)
    assert.equal(saved.profile.name, 'coding-agent')
    assert.equal(saved.profile.model?.default, 'tangle-router/glm-5.3')
    assert.equal(sandbox.dispatches.length, 1, 'saving setup runs no task')
    t.diagnostic(JSON.stringify({ proof: 'free-quota-paid-path', refusedScreen }))
  } finally {
    view.stop()
    await done
    await active.current.close()
    await rm(root, { recursive: true, force: true })
  }
})
