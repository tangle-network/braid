import assert from 'node:assert/strict'
import test from 'node:test'
import { traceAnalysisOutputTokenCap } from '../src/adapters/analysis/trace-analysis-adapter.js'

test('CLI Bridge Claude Code keeps an over-cap completion and records it as advisory', () => {
  assert.equal(traceAnalysisOutputTokenCap('cli-bridge', 'claude-code'), 'advisory')
})

test('a route that enforces max_tokens keeps the engine refusal', () => {
  assert.equal(traceAnalysisOutputTokenCap('cli-bridge', 'codex'), undefined)
  assert.equal(traceAnalysisOutputTokenCap('tangle-inference', 'claude-code'), undefined)
  assert.equal(traceAnalysisOutputTokenCap('tangle-sandbox', 'claude-code'), undefined)
})
