import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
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

// The installed Bridge can probe the binary's version. An ACP initialization records a start.
const runnerProbe = (started: string) => `#!${process.execPath}
if (process.argv.includes('--version')) {
  console.log('scripted ACP 1')
  process.exit(0)
}
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  if (JSON.parse(line).method === 'initialize') require('node:fs').writeFileSync(${JSON.stringify(started)}, 'started')
  process.exit(1)
})
`

for (const [harness, binary, name] of [
  ['qwen-code', 'QWEN_BIN', 'Qwen Code'],
  ['github-copilot', 'COPILOT_BIN', 'GitHub Copilot CLI'],
  ['deepseek-harness', 'DSH_BIN', 'DeepSeek Harness'],
] as const) {
  test(`braid rpc explains why ${name} is unavailable on the pinned Bridge`, {
    timeout: 90_000,
  }, async () => {
    const home = await createBraidRpcHome(harness)
    const bearer = 'scripted-bridge-test'
    const agent = join(home.root, 'runner-probe.cjs')
    const started = join(home.root, 'acp-initialized')
    await writeFile(agent, runnerProbe(started), { mode: 0o700 })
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
      const sent = await rpc.request('send', {
        operationId: 'op-harness-start',
        params: { text: 'Hello' },
      })
      const reason = `${name} is waiting for a CLI Bridge update. Choose another runner for this connection.`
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
    } finally {
      await rpc?.kill()
      bridge.kill()
      await closed
      await home.remove()
    }
  })
}
