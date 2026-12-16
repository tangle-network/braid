import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { shippedPackages, shippedVersions } from './bundle-inputs.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const shipped = shippedVersions(manifest)
// What Braid ships: its installed dependencies and the packages compiled into dist.
const packages = new Set(shippedPackages(root, manifest).map(({ name }) => name))

const forbidden = [
  '@earendil-works/pi-coding-agent',
  '@moonshot-ai/kimi-cli',
  '@opencode-ai/',
  '@nousresearch/hermes',
]
const violations = [...packages].filter((name) =>
  forbidden.some((candidate) => name === candidate || name.startsWith(candidate)),
)

if (!packages.has('@earendil-works/pi-tui')) {
  violations.push('missing @earendil-works/pi-tui')
}

const requiredCohort = [
  '@tangle-network/agent-interface',
  '@tangle-network/agent-runtime',
  '@tangle-network/agent-eval',
  '@tangle-network/agent-provider-cli-bridge',
  '@tangle-network/agent-provider-tangle',
  '@tangle-network/sandbox',
]
for (const name of requiredCohort) {
  const expected = shipped[name]
  if (typeof expected !== 'string') {
    violations.push(`missing shipped dependency ${name}`)
  } else if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(expected)) {
    violations.push(`${name} must use an exact version; found ${expected}`)
  }
}

if (violations.length > 0) {
  process.stderr.write(`Dependency checks failed:\n${violations.join('\n')}\n`)
  process.exitCode = 1
  process.exit()
}

// The audit covers what ships, compiled in or installed, and not the development tools. A finding
// path starts at this project (`.`), then names the direct dependency it came through.
const audit = spawnSync('pnpm', ['audit', '--json'], {
  cwd: root,
  encoding: 'utf8',
  maxBuffer: 256 * 1024 * 1024,
})
let report
try {
  report = JSON.parse(audit.stdout)
} catch {
  process.stderr.write(`pnpm audit returned no report:\n${audit.stderr}\n`)
  process.exitCode = 1
}
if (report !== undefined) {
  if (report.advisories === null || typeof report.advisories !== 'object') {
    process.stderr.write('pnpm audit report has no advisories\n')
    process.exitCode = 1
  }
  const direct = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
  ])
  const blocking = []
  for (const advisory of Object.values(report.advisories ?? {})) {
    const viaShipped = (advisory.findings ?? []).some((finding) =>
      (finding.paths ?? []).some((path) => {
        const first = path.split('>')[1]?.replace(/(?<=.)@[^@/]+$/u, '')
        if (first === undefined || !direct.has(first)) {
          process.stderr.write(`Unrecognized pnpm audit path ${path}\n`)
          process.exitCode = 1
          return false
        }
        return shipped[first] !== undefined
      }),
    )
    if (viaShipped && ['high', 'critical'].includes(advisory.severity))
      blocking.push(`${advisory.severity} ${advisory.module_name}: ${advisory.url}`)
  }
  if (blocking.length > 0) {
    process.stderr.write(
      `Shipped dependencies have a high or critical vulnerability:\n${blocking.join('\n')}\n`,
    )
    process.exitCode = 1
  }
}

if (process.exitCode !== 1)
  process.stdout.write(
    `Shipped dependency graph: ${packages.size} packages; required cohort uses exact manifest pins; Pi TUI present; no copied agent application; no high or critical audit finding\n`,
  )
