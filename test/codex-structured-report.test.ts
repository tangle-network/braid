import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { ExactRegistryRunOpts, TraceAnalysisStore } from '@tangle-network/agent-eval'
import { defineAgentProfile } from '@tangle-network/agent-interface'
import { createTraceAnalysisAdapter } from '../src/adapters/analysis/trace-analysis-adapter.js'
import { createConnectionId } from '../src/domain/ids.js'

test('the question analyst asks Codex for the findings schema', async () => {
  const root = await mkdtemp(join(tmpdir(), 'braid-codex-schema-'))
  const schemaPath = join(root, 'schema.json')
  const script = join(root, 'bridge.mjs')
  await writeFile(
    script,
    [
      "import { readFile, writeFile } from 'node:fs/promises'",
      'const args = process.argv.slice(2)',
      'const input = JSON.parse(await readFile(args[args.indexOf("--input") + 1], "utf8"))',
      `await writeFile(${JSON.stringify(schemaPath)}, JSON.stringify(input.reportSchema ?? null))`,
      'await writeFile(args[args.indexOf("--output") + 1], JSON.stringify({',
      '  answer: "The assistant replied with the single word pong.",',
      '  findings: [],',
      '  trajectory: [],',
      '  modelCalls: 1,',
      '  runtime: {},',
      '}))',
      '',
    ].join('\n'),
  )
  const at = new Date().toISOString()
  try {
    const configured = await createTraceAnalysisAdapter({
      connection: {
        id: createConnectionId('connection-codex-schema'),
        kind: 'cli-bridge',
        name: 'Codex schema bridge',
        endpoint: 'http://127.0.0.1:9',
        providerOptions: { transport: 'local' },
        createdAt: at,
        updatedAt: at,
        lastHealth: { status: 'unknown' },
      },
      profile: defineAgentProfile({
        name: 'Codex schema',
        harness: 'codex',
        model: { default: 'codex/gpt-6.2-astra' },
      }),
      python: { command: process.execPath, args: [script] },
      pythonProbe: async () => ({ status: 'ok' }),
      timeoutMs: 30_000,
    })
    assert.equal(configured.status, 'engine-configured', JSON.stringify(configured))
    const store = {
      async getOverview() {
        return { total_traces: 0, sample_trace_ids: [] }
      },
    } as unknown as TraceAnalysisStore
    const options: ExactRegistryRunOpts = {
      analystIds: ['question'],
      budget: null,
      totalTimeoutMs: 30_000,
      signal: null,
      costLedger: null,
      costLedgerIdentity: null,
      costPhase: null,
      tags: null,
      priorFindings: null,
      chainFindings: false,
      missingInputMode: 'abort',
      applyRegistryHooks: false,
      useRegistryChat: false,
    }
    await configured.registry
      .runExact(
        'run-codex-schema',
        {
          traceStore: store,
          custom: {
            question: {
              question: 'What did the assistant reply?',
              recipe: 'ask',
              sourceDigest: 'digest',
            },
          },
        },
        options,
      )
      .catch(() => undefined)
    const schema = JSON.parse(await readFile(schemaPath, 'utf8')) as { name?: string } | null
    assert.equal(schema?.name, 'trace_analysis_report')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
