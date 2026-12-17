import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'

test('a large native-session store fails independently of the other sources', async () => {
  const producer = process.env.BRAID_PROOF_SESSIONS_CLI
  assert.ok(producer, 'set BRAID_PROOF_SESSIONS_CLI to the installed harness-sessions live CLI')
  const home = await mkdtemp(join(tmpdir(), 'braid-attention-store-'))
  const bin = join(home, 'bin')
  const project = join(home, '.claude', 'projects', 'report')
  const env = {
    HOME: home,
    PATH: [bin, dirname(process.execPath)].join(':'),
    XDG_RUNTIME_DIR: home,
    BRAID_DISCOVERY_RUNS: 'absent-run',
  }
  const cli = resolve('dist/bin/braid.js')
  const read = () => {
    const result = spawnSync(process.execPath, [cli, 'agents', '--json'], {
      cwd: home,
      env,
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
    })
    assert.ifError(result.error)
    assert.equal(result.status, 1, 'the absent Discovery run must remain visible')
    return JSON.parse(result.stdout)
  }
  const record =
    JSON.stringify({
      type: 'user',
      timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'Prepare the report' },
    }) + '\n'
  const add = () => writeFile(join(project, randomUUID() + '.jsonl'), record)
  try {
    await mkdir(project, { recursive: true })
    await mkdir(bin)
    await symlink(producer, join(bin, 'harness-sessions'))
    await add()
    const small = read()
    assert.equal(small.rows.length, 1, 'the installed producer must find the real session file')
    assert.equal(small.rows[0].source, 'native-session')
    assert.deepEqual(small.unavailable, ['Discovery absent-run'])
    for (let batch = 0; batch < 32; batch++) await Promise.all(Array.from({ length: 64 }, add))
    const large = read()
    assert.ok(
      large.unavailable.includes(
        (process.platform === 'darwin' ? 'mac' : hostname().toLowerCase()) + ' sessions',
      ),
      'an oversized native source must be marked unavailable',
    )
    assert.ok(large.unavailable.includes('Discovery absent-run'))
    assert.equal(large.rows.length, 0)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
