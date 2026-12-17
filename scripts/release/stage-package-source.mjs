import { cp, symlink } from 'node:fs/promises'
import { join } from 'node:path'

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

// Prepack rebuilds dist. Keep those writes away from binaries running in other process tests.
export async function stagePackageSource(repository, root) {
  for (const entry of COPIED)
    await cp(join(repository, entry), join(root, entry), { recursive: true })
  await symlink(join(repository, 'node_modules'), join(root, 'node_modules'), 'dir')
}
