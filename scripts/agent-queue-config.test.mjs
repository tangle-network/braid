import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

test('agents emits a partial snapshot when individual source settings are invalid', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'braid-source-config-'))
  try {
    const child = spawnSync(process.execPath, [resolve('dist/bin/braid.js'), 'agents', '--json'], {
      cwd: workspace,
      env: {
        HOME: workspace,
        PATH: workspace,
        BRAID_AGENT_HOSTS: 'host with spaces',
        BRAID_DISCOVERY_RUNS: 'invalid run,absent-run',
        XDG_RUNTIME_DIR: workspace,
      },
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.ifError(child.error)
    assert.equal(child.status, 1)
    const queue = JSON.parse(child.stdout)
    assert.deepEqual(queue.rows, [])
    assert.deepEqual(queue.loading, [])
    const fleet = (process.platform === 'darwin' ? 'mac' : hostname().toLowerCase()) + ' fleet'
    assert.deepEqual(
      queue.unavailable.sort(),
      ['Discovery absent-run', 'Discovery run entry 1', 'SSH host entry 1', fleet].sort(),
    )
    assert.deepEqual(
      queue.sourceIssues.find((issue) => issue.name === fleet),
      {
        name: fleet,
        reason: 'fleet not installed',
        command: 'tangle-tools-deploy install',
      },
    )
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
