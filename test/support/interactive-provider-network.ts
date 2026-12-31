import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type {
  AgentInteractiveSessionAttach,
  AgentInteractiveSessionControlClaim,
  AgentInteractiveSessionRef,
  AgentInteractiveTerminalSession,
} from '@tangle-network/agent-interface'
import type {
  AgentEnvironment,
  AgentEnvironmentEvent,
  AgentEnvironmentProvider,
  AgentTurnResult,
} from '@tangle-network/agent-interface/environment-provider'
import { InteractiveEnvironmentFixture } from './interactive-environment-provider.js'

/** Names the calling process, so a test can tell which Braid process contacted the provider. */
const CLIENT_HEADER = 'x-braid-process'

/** HTTP transport to one stateful provider process, shared by independent Braid children. */
export async function interactiveProviderServer() {
  const fixture = new InteractiveEnvironmentFixture()
  const provider = fixture.provider()
  let environment: AgentEnvironment | undefined
  const delays = new Map<string, number>()
  /** Methods whose next request never arrives, or whose next reply is lost on its way. */
  const lostRequests = new Set<string>()
  const lostReplies = new Set<string>()
  const silent = new Set<string>()
  const calls: string[] = []
  const callsByClient = new Map<string, string[]>()
  /** Every call one Braid process made, by its process id. */
  const callsFrom = (pid: number | string): readonly string[] =>
    callsByClient.get(String(pid)) ?? []
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const args = JSON.parse(Buffer.concat(chunks).toString()) as unknown[]
      const method = request.url?.slice(1) ?? ''
      // `calls` counts control and lifecycle traffic. An owner's open observer stream reads
      // continuously, so its reads are counted apart, in `fixture.observedReads`.
      if (method !== 'observedAfter') calls.push(method)
      const client = request.headers[CLIENT_HEADER]
      if (typeof client === 'string') callsByClient.set(client, [...callsFrom(client), method])
      if (lostRequests.delete(method) || silent.has(method)) return
      const delay = delays.get(method)
      if (delay !== undefined) await new Promise((resolve) => setTimeout(resolve, delay))
      let result: unknown
      if (method === 'capabilities') result = await provider.capabilities()
      else if (method === 'create') {
        environment = await provider.create(args[0] as Parameters<typeof provider.create>[0])
        result = { id: environment.id }
      } else if (method === 'get')
        result = environment === undefined ? null : { id: environment.id }
      else if (method === 'destroy') {
        if (environment === undefined) throw new Error('No environment')
        await environment.destroy?.()
        result = null
      } else if (method === 'attach') result = fixture.noteAttach()
      else if (method === 'observedAfter') {
        fixture.observedReads.push(args[0] as string | undefined)
        // One reader keeps one read open. A read whose client went away is closed at once, as a
        // provider closes a stream nobody reads.
        fixture.observedOpen += 1
        fixture.observedOpenMost = Math.max(fixture.observedOpenMost, fixture.observedOpen)
        let open = true
        const closed = new Promise<undefined>((resolve) => {
          response.once('close', () => {
            if (open) fixture.observedOpen -= 1
            open = false
            resolve(undefined)
          })
        })
        try {
          const read = fixture.observedAfter((args[0] as string | null) ?? undefined)
          result = (await Promise.race([read, closed])) ?? { events: [], ended: false }
        } finally {
          if (open) fixture.observedOpen -= 1
          open = false
        }
      } else if (method === 'observedResult') result = fixture.observedResult()
      else {
        if (environment === undefined) throw new Error('No environment')
        if (method === 'startInteractive') {
          result = await environment.startInteractive?.(args[0] as never)
        } else {
          const session = environment.interactive?.(args[0] as never)
          if (session === undefined) throw new Error('No interactive session')
          const action = session[method as keyof typeof session]
          if (typeof action !== 'function') throw new Error(`No action: ${method}`)
          result = await (action as (argument: unknown) => Promise<unknown>)(args[1])
        }
      }
      if (lostReplies.delete(method)) {
        response.destroy()
        return
      }
      response.setHeader('content-type', 'application/json')
      response.end(JSON.stringify({ result }))
    } catch (error) {
      response.statusCode = 500
      response.end(JSON.stringify({ error: String(error) }))
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    fixture,
    calls,
    callsFrom,
    endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** The provider does what the next request asks, and the connection ends without its reply. */
    loseReply: (method: 'create' | 'startInteractive') => lostReplies.add(method),
    /** The next request never reaches the provider, and its caller waits for an answer. */
    loseRequest: (method: 'create' | 'startInteractive') => lostRequests.add(method),
    /** No request of this kind is ever answered, and its connection stays open. */
    neverAnswer: (method: 'create' | 'startInteractive') => silent.add(method),
    /** Holds each call of one method for `ms`; zero answers at once again. */
    delay: (
      method: 'create' | 'startInteractive' | 'sendPrompt' | 'stop' | 'status',
      ms: number,
    ) => {
      if (ms > 0) delays.set(method, ms)
      else delays.delete(method)
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections()
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

export function networkInteractiveProvider(endpoint: string): AgentEnvironmentProvider {
  const call = async (method: string, args: unknown[], signal?: AbortSignal) => {
    const response = await fetch(`${endpoint}/${method}`, {
      method: 'POST',
      headers: { [CLIENT_HEADER]: String(process.pid) },
      body: JSON.stringify(args),
      ...(signal === undefined ? {} : { signal }),
    })
    const body = (await response.json()) as { result?: unknown; error?: string }
    if (!response.ok) throw new Error(body.error)
    return body.result
  }
  const environment = (id: string): AgentEnvironment =>
    ({
      id,
      provider: 'tangle-sandbox',
      status: async () => 'running',
      async *stream() {},
      destroy: (options) => call('destroy', [], options?.signal).then(() => undefined),
      startInteractive: (request, options) =>
        call('startInteractive', [request], options?.signal) as never,
      // The terminal session's own event stream and result, read by its exact run reference.
      session: (sessionId, options) =>
        ({
          id: sessionId,
          controlRef: options?.controlRef,
          async *events(read?: { since?: string; signal?: AbortSignal }) {
            let since = read?.since
            for (;;) {
              const page = (await call('observedAfter', [since ?? null], read?.signal)) as {
                events: AgentEnvironmentEvent[]
                ended: boolean
              }
              for (const event of page.events) {
                since = event.id
                yield event
              }
              if (page.ended && page.events.length === 0) return
            }
          },
          result: () => call('observedResult', []) as Promise<AgentTurnResult>,
        }) as unknown as ReturnType<NonNullable<AgentEnvironment['session']>>,
      interactive: (ref) =>
        ({
          ref,
          attach: async (request: AgentInteractiveSessionAttach) => {
            const plan = (await call('attach', [ref])) as 'shutdown' | 'live'
            return terminalSession(ref, request.control, plan === 'shutdown')
          },
          status: (_options) => call('status', [ref]) as never,
          claimControl: (command, options) =>
            call('claimControl', [ref, command], options?.signal) as never,
          sendPrompt: (command, options) =>
            call('sendPrompt', [ref, command], options?.signal) as never,
          stop: (command, options) => call('stop', [ref, command], options?.signal) as never,
        }) as ReturnType<NonNullable<AgentEnvironment['interactive']>>,
    }) as AgentEnvironment
  return {
    name: 'tangle-sandbox',
    capabilities: () => call('capabilities', []) as never,
    create: async (request) => {
      const result = (await call('create', [request])) as { id: string }
      return environment(result.id)
    },
    get: async (id) => ((await call('get', [id])) === null ? null : environment(id)),
  }
}

function terminalSession(
  ref: AgentInteractiveSessionRef,
  control: AgentInteractiveSessionControlClaim,
  shutdown: boolean,
): AgentInteractiveTerminalSession {
  const terminalSessionId = 'interactive-fixture-terminal'
  const now = '2026-10-28T00:00:00.000Z'
  return {
    ref: {
      terminalSessionId,
      parentExecutionId: ref.run.executionId,
      name: 'interactive',
      shell: 'bash',
      cwd: '/workspace',
      cols: 80,
      rows: 24,
      createdAt: now,
      lastActivityAt: now,
      expiresAt: '2126-08-16T00:00:00.000Z',
      isRunning: true,
      attachCount: 1,
    },
    cursors: { earliest: 0, latest: 0 },
    control,
    input: async () => undefined,
    resize: async () => undefined,
    detach: async () => ({ status: 'detached', terminalSessionId }),
    close: async () => ({ status: 'closed', terminalSessionId }),
    async *events(options?: { signal?: AbortSignal }) {
      if (shutdown) {
        yield {
          type: 'error',
          message:
            'Terminal connection closed before the process exited ' +
            '(code 1001: Server shutting down)',
        }
        return
      }
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) {
          resolve()
          return
        }
        options?.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
    },
  }
}
