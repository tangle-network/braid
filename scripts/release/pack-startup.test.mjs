import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { pnpmInvocation } from './platform.mjs'

const repository = fileURLToPath(new URL('../../', import.meta.url))
const STARTUP_BUNDLES = ['durable-runtime', 'preview-runtime', 'terminal-runtime'].map(
  (name) => `package/dist/startup/${name}.js`,
)
const COPIED = [
  'package.json',
  'pnpm-workspace.yaml',
  '.npmrc',
  'tsconfig.json',
  'tsconfig.build.json',
  'src',
  'scripts',
  'LICENSE',
  'README.md',
  'THIRD_PARTY_LICENSES.json',
  'THIRD_PARTY_NOTICES.md',
]

// Kept because only a hand-run pack meets this, and the release always builds first: a package
// packed after tsc alone carried no startup bundles, and Braid's 0.3.31 first-frame after-number
// was measured on one. A copy of the repository is packed so the shared dist is left alone.
test('a package packed after tsc alone still carries the startup bundles', {
  timeout: 120_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'braid-pack-startup-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const entry of COPIED)
    await cp(join(repository, entry), join(root, entry), { recursive: true })
  await symlink(join(repository, 'node_modules'), join(root, 'node_modules'), 'dir')
  // What tsc alone leaves behind: the entry point, and no startup bundles.
  await mkdir(join(root, 'dist', 'bin'), { recursive: true })
  await writeFile(join(root, 'dist', 'bin', 'braid.js'), '#!/usr/bin/env node\n')

  const destination = join(root, 'pack')
  await mkdir(destination)
  const pnpm = pnpmInvocation(['pack', '--pack-destination', destination])
  execFileSync(pnpm.file, pnpm.args, { cwd: root, stdio: 'pipe' })
  const tarball = (await readdir(destination)).find((name) => name.endsWith('.tgz'))
  assert.ok(tarball, 'pnpm pack produced no tarball')
  const entries = execFileSync('tar', ['-tzf', join(destination, tarball)], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
  for (const bundle of STARTUP_BUNDLES)
    assert.ok(entries.includes(bundle), `${bundle} is missing from a package packed by hand`)
})
