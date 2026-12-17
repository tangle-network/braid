import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import test from 'node:test'
import { commandLine } from '../src/adapters/attention/commands.js'

test('the command carried by SSH preserves each operand through a POSIX shell', () => {
  const operands = ["reader's copy", 'chapter (two)', '', 'two words']
  const [, argv] = commandLine({ ssh: 'fixture', place: 'fixture' }, 'printf', [
    '<%s>',
    ...operands,
  ])
  assert.deepEqual(argv.slice(-3, -1), ['--', 'fixture'])
  const printed = execFileSync('/bin/sh', ['-c', argv.at(-1)!], { encoding: 'utf8' })
  assert.equal(printed, operands.map((s) => '<' + s + '>').join(''))
})
