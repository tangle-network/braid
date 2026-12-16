import { prepareProofTools } from './build-proof-tools.mjs'
import { build } from 'esbuild'

const root = new URL('../', import.meta.url).pathname

await build({
  absWorkingDir: root,
  entryPoints: {
    'startup/durable-runtime': 'src/startup/durable-runtime.ts',
    'startup/preview-runtime': 'src/startup/preview-runtime.ts',
    'startup/terminal-runtime': 'src/startup/terminal-runtime.ts',
  },
  outdir: 'dist',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22.19',
  conditions: ['node', 'import'],
  entryNames: '[dir]/[name]',
  chunkNames: 'startup/chunks/[name]-[hash]',
  sourcemap: true,
  sourcesContent: false,
  legalComments: 'eof',
  treeShaking: true,
  minifySyntax: true,
  minifyWhitespace: true,
  minifyIdentifiers: true,
  external: [
    '@napi-rs/keyring',
    '@tangle-network/agent-eval',
    '@tangle-network/agent-provider-*',
    '@tangle-network/agent-runtime',
    '@tangle-network/agent-runtime/*',
    '@tangle-network/sandbox',
    'better-sqlite3-multiple-ciphers',
    'keytar',
    'koffi',
  ],
})

// `pnpm pack` runs this as prepack, so a package packed by hand after tsc alone still carries the
// startup bundles (0.3.31's first-frame after-number was measured on one that did not). The proof
// tools are not in the package and need the git checkout, so only the full build makes them.
if (!process.argv.includes('--startup-only')) await prepareProofTools({ force: true })
