/**
 * A grok runner gets the AgentProfile a claude runner gets, through braid's public entry as Fleet starts a lane:
 * `braid --config <one CLI Bridge connection> --profile <file> --runner <harness> --prompt <text>`, the bearer in
 * BRAID_CLI_BRIDGE_AUTH. The Bridge is the runtime fixture; for `grok/` it publishes the document cli-bridge publishes
 * for its Grok ACP backend (the profile's prompt, model and effort; turns in the agent's own retained session), for
 * `claude-code/` the generic one. No model is called.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import type { HeadlessState } from '../src/views/shared/models.js'
import {
  type RuntimeBridgeRequest,
  startRuntimeBridgeServer,
} from './support/runtime-bridge-server.js'

const runners = [
  { harness: 'claude-code', model: 'claude-opus-5-5' },
  { harness: 'grok', model: 'grok-4.7' },
] as const

/** The profile and route a turn ran with: a retained turn's come from its session, a one-shot turn's from its body. */
function materialized(request: RuntimeBridgeRequest) {
  const body = request.session?.body ?? request.body
  return { model: body.model, profile: body.agent_profile as Record<string, unknown> }
}

test('a grok runner gets the AgentProfile a claude runner gets, through the public entry', {
  timeout: 240_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-grok-runner-'))
  const sent = new Map<string, ReturnType<typeof materialized> & { retained: boolean }>()
  try {
    for (const { harness, model } of runners) {
      const bearer = randomBytes(24).toString('hex')
      const reply = `REPLY_${harness.toUpperCase().replaceAll('-', '_')}`
      const bridge = await startRuntimeBridgeServer({
        expectedBearer: bearer,
        advertisedModels: [{ id: `${harness}/${model}`, backend: harness }],
        responseText: reply,
      })
      try {
        // Fleet keeps the lane's braid files in its run directory, outside the checkout it works in.
        const lane = join(root, harness)
        const workspace = join(lane, 'workspace')
        const run = join(lane, 'run')
        await mkdir(workspace, { recursive: true })
        await mkdir(run)
        const profile = {
          name: 'fleet-worker',
          description: 'Fleet worker lane',
          harness,
          model: { default: model, reasoningEffort: 'high' },
          prompt: { appendSystemPrompt: 'End every reply with WORKER-RULE.' },
        }
        const profilePath = join(run, 'profile.json')
        const key = join(run, 'db.key')
        const config = join(run, 'braid.json')
        const record = join(run, 'final.json')
        await writeFile(profilePath, JSON.stringify(profile), { mode: 0o600 })
        await writeFile(key, randomBytes(32).toString('hex'), { mode: 0o600 })
        // The connection file Fleet's braid_lane.mjs writes for a lane's private Bridge.
        const now = new Date().toISOString()
        const id = 'connection-fleet-bridge'
        await writeFile(
          config,
          JSON.stringify({
            connectionId: id,
            databaseKeyFile: key,
            connections: [
              {
                id,
                kind: 'cli-bridge',
                name: 'Fleet lane bridge',
                endpoint: bridge.endpoint,
                createdAt: now,
                updatedAt: now,
                lastHealth: { status: 'unknown' },
                providerOptions: { transport: 'local', capabilityHints: ['stream', 'usage'] },
              },
            ],
          }),
          { mode: 0o600 },
        )
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          NO_COLOR: '1',
          NODE_NO_WARNINGS: '1',
          BRAID_CLI_BRIDGE_ENDPOINT: bridge.endpoint,
          BRAID_CLI_BRIDGE_AUTH: bearer,
          BRAID_STATE_PATH: join(run, 'braid.sqlcipher'),
          XDG_CONFIG_HOME: join(root, `${harness}-config`),
          XDG_DATA_HOME: join(root, `${harness}-data`),
        }
        delete env.FORCE_COLOR
        const child = spawn(
          process.execPath,
          [
            resolve('dist/bin/braid.js'),
            '--plain',
            '--workspace',
            workspace,
            '--config',
            config,
            '--profile',
            profilePath,
            '--runner',
            harness,
            '--prompt',
            `Start the ${harness} lane`,
            '--record-state',
            record,
          ],
          {
            cwd: workspace,
            env,
            signal: AbortSignal.timeout(60_000),
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        )
        let output = ''
        let errorOutput = ''
        let quitting = false
        child.stdout.on('data', (chunk: Buffer) => {
          output += chunk.toString()
          if (!quitting && output.includes('run.finished; status: completed')) {
            quitting = true
            child.stdin.end('/quit\n')
          }
        })
        child.stderr.on('data', (chunk: Buffer) => {
          errorOutput += chunk.toString()
        })
        child.stdin.on('error', () => {})
        const [code] = await once(child, 'close')
        assert.equal(code, 0, `${harness}: ${output} ${errorOutput}`)
        assert.ok(output.includes(reply), `${harness}: ${output}`)
        assert.ok(
          !`${output}${errorOutput}`.includes(bearer),
          `${harness} printed the Bridge bearer`,
        )
        for (const file of await readdir(lane, { recursive: true, withFileTypes: true })) {
          if (!file.isFile()) continue
          const content = await readFile(join(file.parentPath, file.name))
          assert.ok(
            !content.includes(Buffer.from(bearer)),
            `${harness} stored the Bridge bearer in ${file.name}`,
          )
        }
        const final = JSON.parse(await readFile(record, 'utf8')) as { state: HeadlessState }
        assert.equal(final.state.runs.length, 1, harness)
        // The lane's turn is the last request; a validation probe may precede it.
        const turn = bridge.requests.at(-1)
        assert.ok(turn, `${harness} sent no turn`)
        assert.equal(turn.authorization, `Bearer ${bearer}`)
        sent.set(harness, { ...materialized(turn), retained: turn.session !== undefined })
      } finally {
        await bridge.close()
      }
    }
    const claude = sent.get('claude-code')
    const grok = sent.get('grok')
    assert.ok(claude && grok)
    assert.equal(grok.model, 'grok/grok-4.7')
    assert.equal(claude.model, 'claude-code/claude-opus-5-5')
    // Grok continues in the agent's own session, as cli-bridge advertises for it.
    assert.equal(grok.retained, true)
    // The same profile reaches both runners; only its runner and model differ.
    const portable = ({ profile }: { profile: Record<string, unknown> }) => ({
      ...profile,
      harness: undefined,
      model: { ...(profile.model as Record<string, unknown>), default: undefined },
    })
    assert.deepEqual(portable(grok), portable(claude))
    assert.equal(grok.profile.harness, 'grok')
    assert.deepEqual(grok.profile.prompt, {
      appendSystemPrompt: 'End every reply with WORKER-RULE.',
    })
    assert.equal((grok.profile.model as { reasoningEffort?: string }).reasoningEffort, 'high')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
