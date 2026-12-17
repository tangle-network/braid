import assert from 'node:assert/strict'
import { relative } from 'node:path'
import test from 'node:test'
import { localAgentHost, runSourceCommand } from '../src/adapters/attention/commands.js'

test('attention commands use the same absolute search directories as discovery', async () => {
  const saved = process.env.PATH
  try {
    process.env.PATH = relative(process.cwd(), '/usr/bin')
    await assert.rejects(
      async () => runSourceCommand(localAgentHost(), 'printf', ['%s', 'one value']),
      /unavailable/iu,
      'relative search directories must be ignored',
    )
    process.env.PATH = '/usr/bin'
    const result = await runSourceCommand(localAgentHost(), 'printf', ['%s', 'one value'])
    assert.deepEqual(result, { code: 0, output: 'one value' })
  } finally {
    if (saved === undefined) delete process.env.PATH
    else process.env.PATH = saved
  }
})
