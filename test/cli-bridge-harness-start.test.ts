import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import type { ConnectionTestResult } from '../src/app/connection-action-types.js'
import {
  type BraidRpcProcess,
  createBraidRpcHome,
  startBraidRpc,
} from './support/braid-rpc-process.js'

// Braid and the Bridge use their shipped entry points. Only the ACP child is scripted.
// Echoing the prompt lets the assertion distinguish a runner answer from startup success.
const echoAgent = (started: string) => `#!${process.execPath}
if (process.argv.includes('--version')) {
  console.log('scripted ACP 1')
  process.exit(0)
}
const sessionId = require('node:crypto').randomUUID()
const send = (body) => console.log(JSON.stringify({ jsonrpc: '2.0', ...body }))
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === 'initialize') {
    require('node:fs').writeFileSync(${JSON.stringify(started)}, 'started')
    return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } })
  }
  if (method === 'session/new') return send({ id, result: { sessionId } })
  if (method === 'session/prompt') {
    const text = params.prompt.find((part) => part.type === 'text').text
    send({ method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer ' + text }
    } } })
    return send({ id, result: { stopReason: 'end_turn' } })
  }
  send({ id, error: { code: -32601, message: 'Unknown method' } })
})
`

for (const [harness, binary, shutdown, heldRunner] of [
  ['qwen-code', 'QWEN_BIN', 'wait', 'Qwen Code'],
  ['github-copilot', 'COPILOT_BIN', 'wait', undefined],
  ['github-copilot', 'COPILOT_BIN', 'detach', undefined],
  ['deepseek-harness', 'DSH_BIN', 'wait', 'DeepSeek Harness'],
] as const) {
  const title = heldRunner
    ? `braid rpc explains why ${heldRunner} is unavailable on the pinned Bridge`
    : `braid rpc completes a turn with ${harness} and shuts down with ${shutdown}`
  test(title, {
    timeout: 90_000,
  }, async () => {
    const home = await createBraidRpcHome(harness)
    const bearer = 'scripted-bridge-test'
    const agent = join(home.root, 'echo-agent.cjs')
    const started = join(home.root, 'acp-initialized')
    await writeFile(agent, echoAgent(started), { mode: 0o700 })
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
      rpc = await startBraidRpc({ home, harness, model: 'default', endpoint, bearer })
      if (harness === 'qwen-code') {
        const path = join(home.workspace, 'qwen.json')
        const saved = await rpc.request('save_profile', {
          operationId: 'op-qwen-profile',
          params: {
            ref: path,
            profile: {
              name: 'Qwen inventory',
              harness,
              model: { default: 'default' },
              hooks: { stop: [{ command: 'true' }] },
              mcp: { inventory: { transport: 'stdio', command: 'true' } },
            },
          },
        })
        assert.equal(saved.type, 'error', JSON.stringify(saved))
        assert.equal(saved.code, 'PROFILE_INVALID')
        assert.match(saved.message, /BLOCKED_HOOKS/)
        assert.match(saved.message, /BLOCKED_LOCAL_MCP/)
        await assert.rejects(access(path), { code: 'ENOENT' })
      }
      const marker = randomUUID()
      const sent = await rpc.request('send', {
        operationId: 'op-harness-start',
        params: { text: marker },
      })
      if (heldRunner) {
        const reason = `${heldRunner} is waiting for a CLI Bridge update. Choose another runner for this connection.`
        assert.equal(sent.type, 'error', JSON.stringify(sent))
        assert.equal(sent.message, reason)
        const probe = await rpc.request('test_connection', {
          operationId: 'op-held-model-probe',
          params: { connectionId: 'connection-rpc-proof-bridge' },
        })
        assert.equal(probe.type, 'ack', JSON.stringify(probe))
        const verification = (probe.result as ConnectionTestResult).modelVerification
        assert.equal(verification.status, 'incompatible')
        assert.equal(verification.message, reason)
        const { state, view } = await rpc.full()
        assert.equal(view.capabilities['run.send']?.reason, reason)
        assert.equal(state.runs.length, 0)
        await assert.rejects(access(started), { code: 'ENOENT' })
        await rpc.shutdown()
        return
      }
      assert.equal(sent.type, 'ack', JSON.stringify(sent))
      const { state } = await rpc.until('the runner to answer', ({ state }) =>
        state.runs.some((run) => ['failed', 'completed', 'unknown'].includes(run.status)),
      )
      assert.equal(state.runs[0]?.status, 'completed', JSON.stringify(state.runs))
      assert.ok(state.messages.some((message) => message.text.includes(`answer ${marker}`)))
      const sessionId = state.runs[0]?.providerSessionId
      assert.ok(sessionId)
      if (shutdown === 'wait') {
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
      await rpc.shutdown(shutdown)
      if (shutdown === 'detach') {
        rpc = await startBraidRpc({ home, harness, model: 'default', endpoint, bearer })
        await rpc.shutdown('wait')
      }
      const session = await fetch(`${endpoint}/v1/sessions/${encodeURIComponent(sessionId)}`, {
        headers: { authorization: `Bearer ${bearer}` },
      })
      assert.equal(session.status, 200)
      const view = (await session.json()) as { status?: string }
      assert.equal(view.status, shutdown === 'detach' ? 'idle' : 'closed')
    } finally {
      await rpc?.kill()
      bridge.kill()
      await closed
      await home.remove()
    }
  })
}
