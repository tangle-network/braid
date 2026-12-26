import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { canonicalAgentProfileDigest, type AgentProfile } from '@tangle-network/agent-interface'
import {
  type BraidRpcProcess,
  createBraidRpcHome,
  startBraidRpc,
} from './support/braid-rpc-process.js'

// Braid and the Bridge use their shipped entry points. Only the ACP child is scripted.
// Echoing the prompt lets the assertion distinguish a runner answer from startup success.
const echoAgent = `#!${process.execPath}
if (process.argv.includes('--version')) {
  console.log('scripted ACP 1')
  process.exit(0)
}
const sessionId = require('node:crypto').randomUUID()
let mounted = []
const send = (body) => console.log(JSON.stringify({ jsonrpc: '2.0', ...body }))
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
  if (method === 'session/new') {
    mounted = params.mcpServers
    return send({ id, result: { sessionId } })
  }
  if (method === 'session/prompt') {
    const text = params.prompt.find((part) => part.type === 'text').text
    send({ method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer ' + text + ' mounts ' + JSON.stringify(mounted) }
    } } })
    return send({ id, result: { stopReason: 'end_turn' } })
  }
  send({ id, error: { code: -32601, message: 'Unknown method' } })
})
`

for (const [harness, binary] of [
  ['qwen-code', 'QWEN_BIN'],
  ['github-copilot', 'COPILOT_BIN'],
  ['deepseek-harness', 'DSH_BIN'],
] as const) {
  test(`braid rpc completes a turn through the installed Bridge with a ${harness} profile`, {
    timeout: 90_000,
  }, async () => {
    const home = await createBraidRpcHome(harness)
    const bearer = 'scripted-bridge-test'
    const agent = join(home.root, 'echo-agent.cjs')
    await writeFile(agent, echoAgent, { mode: 0o700 })
    const bridge = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { loadConfig, startServer } from '@tangle-network/cli-bridge'
      const bridge = await startServer({
        config: { ...loadConfig(process.env), port: 0 },
        cwd: process.argv[1],
        quiet: true,
      })
      process.send(bridge.url)
    `,
        home.workspace,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: home.root,
          BRIDGE_BACKENDS: harness,
          BRIDGE_BEARER: bearer,
          BRIDGE_DATA_DIR: join(home.root, 'bridge'),
          BRIDGE_HOST: '127.0.0.1',
          BRIDGE_JAIL_MODE: 'off',
          BRIDGE_TRACE: 'off',
          BRIDGE_HOST_MAX_CONCURRENCY: '1',
          BRIDGE_HOST_ACQUIRE_DEADLINE_MS: '300',
          [binary]: agent,
        },
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      },
    )
    const closed = once(bridge, 'close')
    let rpc: BraidRpcProcess | undefined
    try {
      const [endpoint] = await Promise.race([
        once(bridge, 'message', { signal: AbortSignal.timeout(20_000) }),
        closed.then(([code, signal]) => {
          throw new Error(`Bridge exited before startup (code ${code}, signal ${signal})`)
        }),
      ])
      assert.equal(typeof endpoint, 'string')
      const profile =
        harness === 'deepseek-harness'
          ? ({
              name: 'Reviewed inventory',
              harness,
              model: { default: 'default' },
              mcp: {
                inventory: {
                  transport: 'stdio',
                  command: 'true',
                  args: [{ kind: 'public', value: 'reviewed' }],
                },
              },
            } satisfies AgentProfile)
          : undefined
      rpc = await startBraidRpc({
        home,
        harness,
        model: 'default',
        endpoint,
        bearer,
        ...(profile ? { profile } : {}),
      })
      if (profile) {
        const blocked = await rpc.request('send', {
          operationId: 'op-before-approval',
          params: { text: 'Hello' },
        })
        assert.equal(blocked.type, 'error')
        assert.match(JSON.stringify(blocked), /inventory/)
        const accepted = await rpc.request('trust_profile', {
          operationId: 'op-approve-inventory',
          params: { digest: canonicalAgentProfileDigest(profile) },
        })
        assert.equal(accepted.type, 'ack', JSON.stringify(accepted))
      }
      const marker = randomUUID()
      const sent = await rpc.request('send', {
        operationId: 'op-harness-start',
        params: { text: marker },
      })
      assert.equal(sent.type, 'ack', JSON.stringify(sent))
      const { state } = await rpc.until('the runner to answer', ({ state }) =>
        state.runs.some((run) => ['failed', 'completed', 'unknown'].includes(run.status)),
      )
      assert.equal(state.runs[0]?.status, 'completed', JSON.stringify(state.runs))
      assert.ok(state.messages.some((message) => message.text.includes(`answer ${marker}`)))
      if (profile) {
        const response = state.messages.find((message) =>
          message.text.includes(`answer ${marker} mounts `),
        )
        assert.ok(response)
        const mounts: unknown = JSON.parse(response.text.split(' mounts ')[1] ?? 'null')
        assert.ok(Array.isArray(mounts))
        assert.deepEqual(
          mounts.map(({ name, command, args }) => ({ name, command, args })),
          [{ name: 'inventory', command: 'true', args: ['reviewed'] }],
        )
      }
      const sessionId = state.runs[0]?.providerSessionId
      assert.ok(sessionId)
      if (harness === 'qwen-code') {
        const secondHome = await createBraidRpcHome('full-bridge')
        let second: BraidRpcProcess | undefined
        try {
          second = await startBraidRpc({
            home: secondHome,
            harness,
            model: 'default',
            endpoint,
            bearer,
          })
          const attempt = await second.request('send', {
            operationId: 'op-full-bridge',
            params: { text: 'Hello' },
          })
          const failure =
            attempt.type === 'error'
              ? attempt
              : await second.until('full Bridge refusal', (value) =>
                  value.state.runs.some((run) => run.status === 'failed'),
                )
          assert.match(JSON.stringify(failure), /close an idle session/i)
        } finally {
          await second?.kill()
          await secondHome.remove()
        }
      }
      const leavingForResume = harness === 'github-copilot'
      await rpc.shutdown(leavingForResume ? 'detach' : 'wait')
      if (leavingForResume) {
        rpc = await startBraidRpc({ home, harness, model: 'default', endpoint, bearer })
        await rpc.shutdown('wait')
      }
      const session = await fetch(`${endpoint}/v1/sessions/${encodeURIComponent(sessionId)}`, {
        headers: { authorization: `Bearer ${bearer}` },
      })
      assert.equal(session.status, 200)
      const view = (await session.json()) as { status?: string }
      assert.equal(view.status, leavingForResume ? 'idle' : 'closed')
    } finally {
      await rpc?.kill()
      bridge.kill()
      await closed
      await home.remove()
    }
  })
}
