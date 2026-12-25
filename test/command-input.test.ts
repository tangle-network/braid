/**
 * What a person types after a slash, through the parser the package exports. A lost quote or
 * apostrophe changes a stored rule or a confidential placement without any error, and no stronger
 * check sees it: the command still runs.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { parseCommandInput } from '../src/index.js'

test('a command keeps apostrophes and JSON as typed, and quotes group words', () => {
  const rule = '{"name":"it\'s a rule","match":{"tool":"a } b"}}'
  const cases: readonly (readonly [string, readonly string[]])[] = [
    ["/reject don't do that", ["don't", 'do', 'that']],
    [`/automate create ${rule}`, ['create', rule]],
    ['/fork --confidential {"tee": true} go on', ['--confidential', '{"tee": true}', 'go', 'on']],
    ['/fork --confidential={"tee": true}', ['--confidential={"tee": true}']],
    ['/open "two words" x', ['two words', 'x']],
  ]
  for (const [typed, args] of cases) {
    const parsed = parseCommandInput(typed)
    assert.equal(parsed.kind, 'command', typed)
    assert.deepEqual(parsed.kind === 'command' && parsed.args, args, typed)
  }
  assert.equal(parseCommandInput('/open "my chat').kind, 'invalid')
})
