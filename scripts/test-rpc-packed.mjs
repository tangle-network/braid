import { installPackedBraid } from './packed-binary.mjs'
import { runDeterministicRpcProof } from './packed-rpc/deterministic.mjs'
import { execFileSync } from 'node:child_process'
import { runBuiltStartupProof } from './packed-rpc/production-startup.mjs'

const repository = new URL('../', import.meta.url).pathname
const deterministicOnly = process.argv.includes('--deterministic-only')
const packed = await installPackedBraid(repository)

try {
  await runBuiltStartupProof(packed.binary, repository)
  if (deterministicOnly) {
    process.stdout.write('Running the deterministic RPC scenarios without the interactive TUI\n')
  } else {
    execFileSync(
      process.execPath,
      ['scripts/release/first-turn.mjs', '--tarball', packed.tarball, '--packed-rpc'],
      { cwd: repository, stdio: 'inherit' },
    )
  }
  await runDeterministicRpcProof(packed.binary, repository)
} finally {
  await packed.cleanup()
}
