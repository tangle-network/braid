// Runs the new tests of #515, #516, #518 and #520 on the source from before each repair.
// A red here is the wanted result. Never merged.
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createTestDist, removeTestDist } from './scripts/test-dist.mjs'

const temp = realpathSync(tmpdir())
const run = (command, args, env = {}) =>
  spawnSync(command, args, {
    env: { ...process.env, TMPDIR: temp, TMP: temp, ...env },
    encoding: 'utf8',
    maxBuffer: 1 << 28,
  })
const must = (command, args, env) => {
  const result = run(command, args, env)
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`)
  return result
}
const phases = [
  {
    name: '#516 receipts on f7809518 joined with main',
    patch: 'red-proof-516.patch',
    built: true,
    files: [['scripts/agent-queue-receipts.test.mjs', '.']],
  },
  {
    name: "#518 on #515's head e8e15c02",
    patch: 'red-proof-518.patch',
    files: [
      ['cli-bridge-background-job', 'exactly as it was typed'],
      ['cli-bridge-retained-restart', 'a waiting message braid keeps only masked|a waiting message the runner confirmed|a masked message that outlasts|a second braid called never sent'],
      ['failure-cause-after-long-run', 'a waiting message was never sent'],
    ],
  },
  {
    name: '#515, #516 and #520 on main b375b639',
    files: [
      ['attention-readers', 'the next question of a run'],
      ['attention-secret-designation', '.'],
      ['interaction-answer-digest', '.'],
      ['selected-profile-restart', '.'],
      ['cli-bridge-native-resume', 'reconciles an admission error'],
      ['cli-bridge-retained-restart', 'a lost message that Braid keeps'],
      ['interactive-observer-process', 'recovers with the keys of the first start|that Braid keeps only masked is not repeated'],
      ['cli-bridge-continuation-refusal', 'when the reply to a message is lost|a message lost before the Bridge got it|a lost message that Braid keeps only masked|never answers a message|a message cancelled while Braid|only asks, and|a message steered into a running'],
    ],
  },
]
const table = []
for (const phase of phases) {
  console.log(`\n===== PHASE ${phase.name}`)
  if (phase.patch) must('git', ['apply', phase.patch])
  must('pnpm', ['run', 'build'])
  const dist = await createTestDist('test')
  const env = { BRAID_TEST_DIST: dist }
  must(process.execPath, ['scripts/clean-tests.mjs'], env)
  const compiled = run('pnpm', ['exec', 'tsc', '-p', 'tsconfig.test.json', '--outDir', dist])
  for (const line of compiled.stdout.split('\n').filter((line) => line.includes('error TS')))
    console.log(`TYPES ${line}`)
  for (const [file, pattern] of phase.files) {
    const path = phase.built ? file : join(dist, 'test', `${file}.test.js`)
    const result = run(process.execPath, ['--test', '--test-reporter=tap', `--test-name-pattern=${pattern}`, path], env)
    console.log(`----- ${file}`)
    console.log(result.stdout.split('\n').map((line) => line.slice(0, 1500)).join('\n'))
    if (result.stderr) console.log(result.stderr.slice(-3000))
    const lines = result.stdout.split('\n')
    lines.forEach((line, index) => {
      const found = /^\s*(ok|not ok) \d+ - (.*)$/u.exec(line)
      if (!found || /# SKIP/u.test(line)) return
      const rest = lines.slice(index + 1, index + 14)
      const at = rest.findIndex((text) => /^\s*error:/u.test(text))
      const why = at === -1 ? '' : rest.slice(at, at + 3).map((text) => text.trim()).join(' ').slice(0, 260)
      table.push(`${found[1] === 'ok' ? 'GREEN' : 'RED  '} | ${phase.name} | ${found[2]} | ${found[1] === 'ok' ? '' : why}`)
    })
  }
  await removeTestDist(dist)
  if (phase.patch) must('git', ['apply', '-R', phase.patch])
}
console.log('\nRED PROOF TABLE')
for (const line of table) console.log(`PROOF ${line}`)
