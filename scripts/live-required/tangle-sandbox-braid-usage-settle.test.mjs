import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'

import { Sandbox } from '@tangle-network/sandbox'

import { resourceDelta } from './tangle-sandbox-braid-stress-support.mjs'
import { settledUsage } from './tangle-sandbox-braid-stress.mjs'

const ZERO = { activeSandboxes: 0 }
const FAST = { timeoutMs: 5_000, intervalMs: 20 }
const SHORT = { timeoutMs: 200, intervalMs: 20 }

/** A Sandbox API whose /usage gauge reads the next value in `readings`, then repeats the last. */
async function usageServer(readings) {
  const requests = []
  const server = createServer((request, response) => {
    if (request.url?.startsWith('/usage') !== true) {
      response.writeHead(404).end()
      return
    }
    const activeSandboxes = readings[Math.min(requests.length, readings.length - 1)]
    requests.push(activeSandboxes)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(
      JSON.stringify({
        computeMinutes: 0,
        gpuSeconds: 0,
        gpuCostUsd: 0,
        activeSandboxes,
        totalSandboxes: 0,
        periodStart: '2026-12-01T00:00:00.000Z',
        periodEnd: '2027-01-01T00:00:00.000Z',
      }),
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  return {
    requests,
    client: new Sandbox({ baseUrl: `http://127.0.0.1:${port}`, apiKey: 'usage-settle-proof' }),
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('a gauge that trails confirmed cleanup is read until it returns to the baseline', async () => {
  const api = await usageServer([2, 2, 1, 0])
  try {
    const reading = await settledUsage(api.client, 'after', ZERO, FAST)
    assert.equal(reading.settle.converged, true)
    assert.equal(reading.value.activeSandboxes, 0)
    assert.deepEqual(api.requests, [2, 2, 1, 0])
    assert.equal(resourceDelta(reading.value, ZERO).activeSandboxes, 0)
  } finally {
    await api.close()
  }
})

test('a gauge that never returns is reported as the residue it is', async () => {
  const api = await usageServer([2])
  try {
    const reading = await settledUsage(api.client, 'after', ZERO, SHORT)
    assert.equal(reading.settle.converged, false)
    assert.equal(reading.value.activeSandboxes, 2)
    assert.equal(resourceDelta(reading.value, ZERO).activeSandboxes, 2)
    assert.ok(api.requests.length > 1, 'the gauge was read more than once before it was judged')
  } finally {
    await api.close()
  }
})

test('a gauge already at the baseline is read once', async () => {
  const api = await usageServer([0])
  try {
    const reading = await settledUsage(api.client, 'after', ZERO)
    assert.equal(reading.settle.converged, true)
    assert.equal(api.requests.length, 1)
  } finally {
    await api.close()
  }
})
