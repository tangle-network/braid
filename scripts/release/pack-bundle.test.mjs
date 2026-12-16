import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { pnpmInvocation } from './platform.mjs'

const repository = fileURLToPath(new URL('../../', import.meta.url))
// The bundle's own files: the shared chunks, Runtime's writer thread beside them, the compiled-in
// license texts, and modules that are entries only because scripts load them by path.
const BUNDLE_FILES = [
  'package/dist/chunks/durable-writer-thread.js',
  'package/dist/THIRD_PARTY_LICENSES.txt',
  'package/dist/index.js',
  'package/dist/startup/preview-runtime.js',
  'package/dist/adapters/connections/production-connection-credentials.js',
]
const COPIED = [
  'package.json',
  'pnpm-lock.yaml',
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

// Kept because only a hand-run pack meets this, and the release always builds first: tsc emits
// only declarations, so a package packed after tsc alone would ship no JavaScript but the entry it
// was given. A copy of the repository is packed so the shared dist is left alone.
test('a package packed after tsc alone carries the bundle', { timeout: 120_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'braid-pack-bundle-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  for (const entry of COPIED)
    await cp(join(repository, entry), join(root, entry), { recursive: true })
  await symlink(join(repository, 'node_modules'), join(root, 'node_modules'), 'dir')
  // What a hand-run tsc leaves behind stands in as a lone entry point: no bundle, no chunks.
  await mkdir(join(root, 'dist', 'bin'), { recursive: true })
  await writeFile(join(root, 'dist', 'bin', 'braid.js'), '#!/usr/bin/env node\n')

  const destination = join(root, 'pack')
  await mkdir(destination)
  const pnpm = pnpmInvocation(['pack', '--pack-destination', destination])
  execFileSync(pnpm.file, pnpm.args, { cwd: root, stdio: 'pipe' })
  const tarball = (await readdir(destination)).find((name) => name.endsWith('.tgz'))
  assert.ok(tarball, 'pnpm pack produced no tarball')
  const archive = join(destination, tarball)
  const entries = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' })
    .split('\n')
    .filter(Boolean)
  for (const file of BUNDLE_FILES)
    assert.ok(entries.includes(file), `${file} is missing from a package packed by hand`)
  const binary = execFileSync('tar', ['-xzOf', archive, 'package/dist/bin/braid.js'], {
    encoding: 'utf8',
  })
  // The bundled binary loads its argument parser from the entry beside it; the stand-in does not.
  assert.match(binary, /\.\/args\.js/u, 'the packed binary is not the bundle')
})
