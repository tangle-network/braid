import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

import { startTerminal } from '../first-run/terminal.mjs'
import { readJson } from '../live-core/discovery.mjs'

import { SCRIPTED_ROUTE } from '../release/scripted-opencode.mjs'

export async function runPackedFirstRun({ binary, home, environment: clean, endpoint, provider }) {
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/u)
  const workspace = await mkdtemp(join(tmpdir(), 'braid-packed-first-run-'))
  const keyDirectory = await mkdtemp(join(tmpdir(), 'braid-packed-key-'))
  const keyPath = join(keyDirectory, 'database.key')
  await writeFile(keyPath, Buffer.alloc(32, 7), { mode: 0o600 })
  await chmod(keyPath, 0o600)
  const health = await readJson(endpoint, '/health?ready=1')
  assert.equal(health.status, 'ok', `isolated Bridge health is not ok: ${JSON.stringify(health)}`)
  assert.ok(
    Array.isArray(health.backends) &&
      health.backends.some((backend) => backend?.name === 'opencode' && backend?.state === 'ready'),
    `isolated Bridge has no ready opencode backend: ${JSON.stringify(health)}`,
  )
  const models = await readJson(endpoint, '/v1/models')
  assert.ok(
    Array.isArray(models.data) && models.data.some((model) => model?.id === SCRIPTED_ROUTE),
    `isolated Bridge does not advertise ${SCRIPTED_ROUTE}: ${JSON.stringify(models)}`,
  )
  const environment = {
    ...clean,
    TERM: 'xterm-256color',
    NO_COLOR: '1',
    NODE_NO_WARNINGS: '1',
    BRAID_STATE_PATH: join(workspace, 'braid.sqlite'),
    BRAID_CLI_BRIDGE_ENDPOINT: endpoint,
    BRAID_MODEL_VALIDATION_TIMEOUT_MS: '120000',
  }
  delete environment.FORCE_COLOR

  async function runTui(args, expectedResponse, expectSetup, prompt) {
    const recordPath = join(workspace, `startup-${expectSetup ? 'first' : 'restart'}.json`)
    const terminal = startTerminal(binary, home, environment, AbortSignal.timeout(180_000), [
      ...args,
      '--prompt',
      prompt,
      '--record-state',
      recordPath,
    ])
    const screen = () => terminal.screen().replace(/\s+/gu, ' ')
    const see = (text) => terminal.waitFor(() => screen().includes(text), text)
    const confirm = async () => {
      await see('review and start')
      const review = screen()
      for (const value of [
        'OpenCode',
        SCRIPTED_ROUTE.slice('opencode/'.length),
        'Local CLI Bridge',
        'effort:',
        'workdir:',
        'verification:',
        'unsupported:',
      ])
        assert.ok(review.includes(value), `missing ${value} on the review\n${review}`)
      terminal.write('\r')
      await see('selection applied')
      terminal.write('\r')
    }
    try {
      if (expectSetup) {
        // A ready runner opens on review. An explicit profile list can open one
        // step earlier. Read the rendered frame before sending the first Enter.
        await terminal.waitFor(
          () => /choose an AgentProfile|choose a connection|review and start/u.test(screen()),
          'first-run setup',
        )
        if (screen().includes('choose an AgentProfile')) {
          terminal.write('\r')
          await see('choose a connection')
        }
        if (screen().includes('choose a connection')) terminal.write('\r')
        await confirm()
      }
      await terminal.waitFor(
        () => screen().includes(expectedResponse) && screen().includes('new message'),
        'the complete scripted answer and the composer',
      )
      if (expectSetup) {
        terminal.write('\u000b')
        await see('Setup')
        await terminal.keys('\u001b[B', '\r')
        await see('choose an AgentProfile')
        terminal.write('\r')
        await see('choose a connection')
        terminal.write('\r')
        await confirm()
        await see('new message')
      }
      terminal.write('\u0003')
      await terminal.waitFor(
        () => screen().toLowerCase().includes('ctrl+c again to quit'),
        'safe exit',
      )
      terminal.write('\u0003')
      const exit = await terminal.waitForExit()
      assert.equal(exit.exitCode, 0, `packed TUI exited ${exit.exitCode}\n${screen()}`)
      const recorded = JSON.parse(await readFile(recordPath, 'utf8'))
      const promptRuns = recorded.state.messages.filter(
        (message) => message.role === 'user' && message.text === prompt,
      )
      assert.equal(promptRuns.length, 1, 'startup prompt must admit exactly one user turn')
      assert.equal(recorded.state.runs.filter((run) => run.id === promptRuns[0].runId).length, 1)
      provider.verifyMarker(expectedResponse)
      return screen()
    } finally {
      terminal.close()
    }
  }

  try {
    const firstOutput = await runTui(
      [
        '--workspace',
        workspace,
        '--no-color',
        '--runner',
        'opencode',
        '--model',
        SCRIPTED_ROUTE,
        '--database-key-file',
        keyPath,
      ],
      'BRAID_PACKED_OK',
      true,
      'Join these pieces: BRAID_ + PACKED_OK',
    )
    const configPath = join(workspace, '.braid', 'config.json')
    const saved = JSON.parse(await readFile(configPath, 'utf8'))
    const savedProfile = saved.profile
    if (savedProfile?.harness !== 'opencode')
      throw new Error(`packed setup saved the wrong runner\n${firstOutput}`)
    if (savedProfile?.model?.default !== SCRIPTED_ROUTE.slice('opencode/'.length))
      throw new Error(`packed setup did not persist the discovered model\n${JSON.stringify(saved)}`)
    if (saved.connections?.[0]?.endpoint !== endpoint)
      throw new Error(
        `packed setup did not persist the selected bridge endpoint\n${JSON.stringify(saved)}`,
      )
    if (saved.databaseKeyFile !== keyPath)
      throw new Error(
        `packed setup did not persist the external database key path\n${JSON.stringify(saved)}`,
      )
    if (/secret|token|api[_-]?key/iu.test(JSON.stringify(saved)))
      throw new Error(`packed setup persisted credential material\n${JSON.stringify(saved)}`)
    saved.databaseKeyFile = relative(join(workspace, '.braid'), keyPath)
    await writeFile(configPath, `${JSON.stringify(saved)}\n`, { mode: 0o600 })
    await runTui(
      ['--workspace', workspace, '--no-color'],
      'BRAID_PACKED_RESTART_OK',
      false,
      'Join these pieces: BRAID_ + PACKED_RESTART_OK',
    )
    return { model: SCRIPTED_ROUTE, workspace }
  } finally {
    await Promise.all([
      rm(workspace, { force: true, recursive: true }),
      rm(keyDirectory, { force: true, recursive: true }),
    ])
  }
}
