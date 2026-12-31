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
  { name: 'the repair', patch: 'fix-src.patch', files: [['interactive-observer-process', 'is not answered is asked for once more|is never answered ends|answers late, but within|answers after Braid asked again']] },
  { name: 'main e0352611', files: [['interactive-observer-process', 'is not answered is asked for once more|is never answered ends|answers late, but within|answers after Braid asked again']] },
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
