import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveModelPricing } from '@tangle-network/agent-eval'
import { managedAnalysisRunner } from '../src/adapters/analysis/managed-analysis-runtime.js'
import { traceAnalysisOutputTokenCap } from '../src/adapters/analysis/trace-analysis-adapter.js'

// OpenAI's published standard rate for gpt-6.2-astra, read 2026-12-02.
// Per 1K tokens. The alias codex/default is not a price.
const publishedAstra = {
  input: 0.008,
  output: 0.04,
  cacheRead: 0.0004,
  cacheWrite: 0.01,
  longPrompt: {
    aboveTokens: 272_000,
    input: 0.016,
    output: 0.06,
    cacheRead: 0.0008,
    cacheWrite: 0.02,
  },
}

test('the served Codex model is priced and the alias is not', () => {
  assert.deepEqual(resolveModelPricing('gpt-6.2-astra'), publishedAstra)
  assert.deepEqual(resolveModelPricing('codex/gpt-6.2-astra'), publishedAstra)
  assert.equal(resolveModelPricing('codex/default'), null)
  assert.equal(traceAnalysisOutputTokenCap('cli-bridge', 'codex'), undefined)
})

test('the analysis resolver accepts the published 3.0.6 cohort', () => {
  const runner = managedAnalysisRunner({
    platform: 'linux',
    architecture: 'x64',
    resolvePackage: () => '/uv/bin.cjs',
  })
  assert.ok(runner)
  const args = runner.args
  assert.ok(args.includes('agent-eval-rpc[dspy]==3.0.6'))
  // Wheel 2026-12-06T09:46:50.818380Z, sdist 2026-12-06T09:46:52.467593Z.
  assert.ok(args.includes('2026-12-06T09:46:53Z'))
})
