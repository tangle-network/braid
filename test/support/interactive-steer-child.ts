import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { TuiMainScreen } from '@earendil-works/pi-tui'
import { presentNativeInteractiveRun } from '../../src/bin/native-interactive-actions.js'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { NativeInteractiveRunBroker } from '../../src/adapters/runtime/native-interactive-run-broker.js'
import type { PreparedTangleRetainedConnection } from '../../src/adapters/runtime/production-tangle-sandbox-backend.js'
import { TangleRetainedInteractiveExecutionPort } from '../../src/adapters/runtime/tangle-retained-interactive-execution.js'
import { createApplicationUiController } from '../../src/adapters/tui/application-ui-controller.js'
import {
  laneStatePath,
  type ProgramStatusReport,
  reportAttention,
} from '../../src/bin/attention-reporters.js'
import { watchDetachedTerminalRuns } from '../../src/bin/detached-terminal-watch.js'
import { canonicalDigest } from '../../src/domain/canonical.js'
import { createOperationId, parseDigestValue } from '../../src/domain/ids.js'
import type { RuntimeEventEnvelope } from '../../src/domain/runtime-events.js'
import type { ExecuteTurnInput } from '../../src/ports/execution.js'
import { createDurableBraidApplication } from '../../src/startup/durable-runtime.js'
import { runRpc } from '../../src/views/headless/rpc.js'
import { BraidTerminalApp } from '../../src/views/tui/terminal-app.js'
import { createBraidTheme } from '../../src/views/tui/theme.js'
import { FileCredentialStore } from './file-credentials.js'
import { networkInteractiveProvider } from './interactive-provider-network.js'
import { RecordingTerminal } from './recording-terminal.js'
import { type CitedClaim, SessionCitingAnalyst } from './session-citing-analyst.js'

const root = process.env.STEER_TEST_ROOT ?? ''
const profile = defineAgentProfile({
  name: 'interactive process integration',
  harness: 'claude-code',
  model: { default: 'anthropic/claude-sonnet-4-5', provider: 'anthropic' },
})
const provider = networkInteractiveProvider(process.env.STEER_TEST_ENDPOINT ?? '')
/** A short stream idle bound, so a quiet terminal takes milliseconds; zero keeps production's. */
const idleMs = Number(process.env.STEER_TEST_STREAM_IDLE ?? 0)
/** How long one step of a start may wait for the provider; zero keeps production's limit. */
const dispatchLimitMs = Number(process.env.STEER_TEST_DISPATCH_LIMIT ?? 0)
const broker = new NativeInteractiveRunBroker()
const execution = new TangleRetainedInteractiveExecutionPort({
  resolve: async () =>
    ({
      profile,
      model: profile.model?.default,
      runner: profile.harness,
      provider,
      capabilities: await provider.capabilities(),
      idleTtlSeconds: 1_800,
      observation: {
        snapshot: async () => ({
          kind: 'sandbox',
          provider: 'tangle-sandbox',
          lifecycle: 'ready',
          lifecycleMode: 'retained',
          cleanup: 'explicit',
          continuity: 'session',
          location: 'remote',
          createdAt: '2026-10-28T00:00:00.000Z',
          observedAt: '2026-10-28T00:00:00.000Z',
          unavailable: [],
        }),
      },
    }) as unknown as PreparedTangleRetainedConnection,
  broker,
  journalRoot: join(root, 'runtime-journal'),
  // The same share of the idle bound that production keeps between 10 s and 45 s.
  ...(idleMs > 0 ? { livenessMs: Math.floor(idleMs / 4.5) } : {}),
})
/** The production port with the short bounds the application reads from it. */
const bounded =
  idleMs > 0 || dispatchLimitMs > 0
    ? new Proxy(execution, {
        get(target, property) {
          if (property === 'streamIdleMs' && idleMs > 0) return idleMs
          if (property === 'dispatchLimitMs' && dispatchLimitMs > 0) return dispatchLimitMs
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    : execution
/**
 * A detach a test armed to happen at the instant the runner's next observed event arrives, as
 * when a user presses Ctrl+] while the runner is still talking.
 */
let detachAsItSpeaks: (() => void) | undefined
let armedDetach: Promise<void> | undefined
const speaking = new Proxy(bounded, {
  get(target, property) {
    if (property === 'streamTurn')
      return async function* (turn: ExecuteTurnInput) {
        for await (const envelope of target.streamTurn(turn)) {
          if (envelope.sequence > 1 && detachAsItSpeaks !== undefined) {
            const detach = detachAsItSpeaks
            detachAsItSpeaks = undefined
            detach()
          }
          yield envelope
        }
      }
    const value = Reflect.get(target, property, target)
    return typeof value === 'function' ? value.bind(target) : value
  },
})
const { app } = await createDurableBraidApplication({
  path: join(root, 'braid.db'),
  storageRoot: root,
  profile,
  execution: speaking,
  credentialStore: new FileCredentialStore(join(root, 'credentials')),
  // A review of this process's runs answers with these claims, each quoting the run's journal.
  ...(process.env.STEER_TEST_CLAIMS === undefined
    ? {}
    : {
        intelligence: {
          analyst: new SessionCitingAnalyst(
            JSON.parse(process.env.STEER_TEST_CLAIMS) as CitedClaim[],
          ),
        },
      }),
  ...(Number(process.env.STEER_TEST_CANCEL_TIMEOUT ?? 0) > 0
    ? { cancelTimeoutMs: Number(process.env.STEER_TEST_CANCEL_TIMEOUT) }
    : Number(process.env.STEER_TEST_TIMEOUT ?? 5_000) < 1_000
      ? { cancelTimeoutMs: 30 }
      : {}),
  ...{ steerTimeoutMs: Number(process.env.STEER_TEST_TIMEOUT ?? 5_000) },
})
await app.whenDurable()
// As the interface runner does: a session this process detaches is still read while it runs.
const detachedTerminals = watchDetachedTerminalRuns({
  current: () => ({ app, nativeInteractive: broker }),
})
/**
 * The follow of each run this process started or attached. Braid's terminal command holds it and
 * waits for it after a detach, so a user attaches again only once the follow has let go.
 */
const following = new Map<string, Promise<unknown>>()

/** What a user types, and what must be on screen before the next step. */
interface ScreenStep {
  /** Each entry reaches the terminal as one read. */
  readonly keys?: readonly string[]
  /** A pattern the screen must show; the frame it matched is returned. */
  readonly until?: string
  /** Saves the matched frame and the recording so far under this name. */
  readonly capture?: string
  /** Tell the driving process when this frame is on screen. */
  readonly notify?: boolean
}

/**
 * Draws this process's application at 80x24, types what a user would, and returns the frame at
 * each wait, so a test reads the same screen a person does across a real process boundary. The
 * session reports its state as the interface runner does: to the terminal it draws on, and to the
 * state file beside a configuration at `<root>/braid.json`.
 */
async function drawn(
  steps: readonly ScreenStep[],
  operationId: string,
  onFrame: () => void,
): Promise<{ frames: string[][]; reports: ProgramStatusReport[] }> {
  app.initialize(root)
  await app.whenDurable()
  const terminal = new RecordingTerminal(80, 24)
  let operation = 0
  const controller = createApplicationUiController(app)
  const reports: ProgramStatusReport[] = []
  const attention = reportAttention({
    controller,
    statePath: laneStatePath(join(root, 'braid.json')),
  })
  const view = new BraidTerminalApp({
    controller,
    tui: new TuiMainScreen(terminal),
    theme: createBraidTheme(false),
    workspace: root,
    nextOperationId: () => `${operationId}-screen-${++operation}`,
  })
  attention.attachTerminal((status) => {
    reports.push(status)
    terminal.setProgramStatus(status)
  })
  const done = view.start()
  const frames: string[][] = []
  try {
    await terminal.waitForRender()
    for (const step of steps) {
      for (const key of step.keys ?? []) terminal.sendInput(key)
      await terminal.waitForRender()
      if (step.until === undefined) continue
      const pattern = new RegExp(step.until, 'u')
      const deadline = Date.now() + 30_000
      while (!pattern.test(terminal.getViewport().join('\n'))) {
        if (Date.now() > deadline) {
          const shown = terminal.getViewport().filter((line) => line.trim().length > 0)
          throw new Error(`the screen never showed ${step.until}:\n${shown.join('\n')}`)
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      await terminal.waitForRender()
      const frame = terminal.getViewport()
      frames.push(frame)
      if (step.notify) onFrame()
      const captureRoot = process.env.BRAID_ATTENTION_CAPTURE_ROOT
      if (step.capture !== undefined && captureRoot) {
        await mkdir(captureRoot, { recursive: true })
        const text = frame.join('\n').replace(/[ \t]+$/gmu, '')
        await writeFile(join(captureRoot, `${step.capture}.txt`), `${text}\n`)
        await writeFile(join(captureRoot, `${step.capture}.cast`), terminal.cast(step.capture))
      }
    }
  } finally {
    view.stop()
    await done
    await attention.dispose()
  }
  return { frames, reports }
}

/** What `braid rpc` answers a program that asks for this application's state, then leaves. */
async function rpcState(): Promise<unknown[]> {
  const lines = [
    {
      version: 1,
      requestId: 'req-init',
      command: 'initialize',
      params: { workspace: root, subscribe: false },
    },
    {
      version: 1,
      requestId: 'req-summary',
      command: 'get_state',
      params: { projection: 'summary' },
    },
    { version: 1, requestId: 'req-full', command: 'get_state', params: { projection: 'full' } },
  ]
  const responses: unknown[] = []
  async function* input(): AsyncGenerator<string> {
    yield `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`
  }
  await runRpc(createApplicationUiController(app), input(), {
    write: (chunk) => {
      responses.push(JSON.parse(chunk))
      return true
    },
  })
  return responses
}

process.send?.({ ready: true, state: app.state() })
process.on(
  'message',
  (input: {
    id: number
    command: string
    operationId: string
    runId: string
    text: string
    event?: unknown
    steps?: readonly ScreenStep[]
  }) => {
    void (async () => {
      let result: unknown
      if (input.command === 'rpc') {
        // The rpc session closes the application when its input ends, as `braid rpc` does.
        await detachedTerminals.dispose()
        const events = app.events()
        const responses = await rpcState()
        process.send?.({ id: input.id, result: { responses }, state: app.state(), events })
        return
      }
      if (input.command === 'send') {
        app.initialize(root)
        await app.whenDurable()
        const sent = app.send({
          operationId: input.operationId,
          text: input.text,
          mode: 'interactive',
        })
        await sent.admissionReady
        following.set(sent.runId, sent.completion)
        while ((app.state().runs[0]?.lastProviderSequence ?? 0) < 1)
          await new Promise((resolve) => setTimeout(resolve, 5))
        result = { runId: sent.runId }
      } else if (input.command === 'steer') {
        const receipt = await app.steer(input)
        await receipt.completion
        result = { acknowledgement: receipt.acknowledgement, replayed: receipt.replayed }
      } else if (input.command === 'detach') {
        const receipt = await app.detachRun(input)
        await receipt.completion
        await following.get(input.runId)?.catch(() => undefined)
        following.delete(input.runId)
      } else if (input.command === 'arm-detach') {
        armedDetach = new Promise<void>((resolve, reject) => {
          detachAsItSpeaks = () => {
            app
              .detachRun(input)
              .then((receipt) => receipt.completion)
              .then(() => resolve(), reject)
          }
        })
        void armedDetach.catch(() => undefined)
      } else if (input.command === 'armed-detach') {
        await armedDetach
        await following.get(input.runId)?.catch(() => undefined)
        following.delete(input.runId)
      } else if (input.command === 'duplicate') {
        const event = input.event as RuntimeEventEnvelope
        await app.ingestRuntimeEvent(event)
        await app.ingestRuntimeEvent(event)
      } else if (input.command === 'view') {
        app.initialize(root)
        await app.whenDurable()
        const sent = app.send({
          operationId: input.operationId,
          text: input.text,
          mode: 'interactive',
        })
        await sent.admissionReady
        while ((app.state().runs[0]?.lastProviderSequence ?? 0) < 1)
          await new Promise((resolve) => setTimeout(resolve, 5))
        process.send?.({
          id: input.id,
          result: { ready: true },
          state: app.state(),
          events: app.events(),
        })
        await presentNativeInteractiveRun(
          {
            current: () => ({ app, nativeInteractive: broker }),
            terminal: { columns: 80, rows: 24, start() {}, stop() {}, write() {} },
            signals: () => ({ takeOver: () => () => undefined }),
            suspend() {},
            resume() {},
            nextOperationId: () => `${input.operationId}-terminal`,
            holderId: 'braid',
          },
          sent.runId,
          sent.completion,
        )
        result = { ready: true }
      } else if (input.command === 'view-and-detach') {
        // The user presses Ctrl+] and types at once. A terminal that splits one read into key
        // sequences, as Pi's ProcessTerminal does, hands Braid the chord and every key after it
        // in the same tick.
        app.initialize(root)
        await app.whenDurable()
        const sent = app.send({
          operationId: input.operationId,
          text: input.text,
          mode: 'interactive',
        })
        await sent.admissionReady
        while ((app.state().runs[0]?.lastProviderSequence ?? 0) < 1)
          await new Promise((resolve) => setTimeout(resolve, 5))
        const resumed: string[] = []
        const presented = await presentNativeInteractiveRun(
          {
            current: () => ({ app, nativeInteractive: broker }),
            terminal: {
              columns: 80,
              rows: 24,
              start(onInput) {
                setImmediate(() => {
                  for (const key of ['\u001d', ...input.text.slice(0, 5)]) onInput(key)
                })
              },
              stop() {},
              write() {},
            },
            signals: () => ({ takeOver: () => () => undefined }),
            suspend() {},
            resume(typed) {
              resumed.push(...typed)
            },
            nextOperationId: () => `${input.operationId}-terminal`,
            holderId: 'braid',
          },
          sent.runId,
          sent.completion,
        )
        result = { presented, resumed }
      } else if (input.command === 'reconcile') {
        await app.reconcileRun({ operationId: input.operationId, runId: input.runId })
      } else if (input.command === 'cancel') {
        const receipt = await app.cancelRun(input)
        await receipt.completion
        result = { acknowledgement: receipt.acknowledgement }
      } else if (input.command === 'reconnect') {
        const completion = app.reconnectRun(input)
        following.set(input.runId, completion)
        await Promise.race([
          broker.waitForHandle(input.runId),
          completion.then(() => {
            throw new Error('Reconnect ended before handle publication')
          }),
        ])
        void completion.catch(() => undefined)
      } else if (input.command === 'shutdown') {
        // The interface runner ends every read of a detached session before it lets Braid quit.
        await detachedTerminals.dispose()
        await app.shutdown({ operationId: input.operationId }).completion
        await app.close()
      } else if (input.command === 'conditional') {
        const at = new Date().toISOString()
        await app.configuration.requestOperation({
          expectedRevision: app.state().revision,
          operation: {
            id: createOperationId(input.operationId),
            kind: 'connection-change',
            requestDigest: parseDigestValue(canonicalDigest(input)),
            status: 'pending',
            createdAt: at,
            updatedAt: at,
          },
        })
      } else if (input.command === 'screen') {
        result = await drawn(input.steps ?? [], input.operationId, () =>
          process.send?.({ id: input.id, frameReady: true }),
        )
      } else if (input.command === 'state') result = app.state()
      else throw new Error(`Unknown command: ${input.command}`)
      await app.whenDurable()
      process.send?.({ id: input.id, result, state: app.state(), events: app.events() })
      if (input.command === 'shutdown') process.disconnect?.()
    })().catch((error: unknown) => process.send?.({ id: input.id, error: String(error) }))
  },
)
