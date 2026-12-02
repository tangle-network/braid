import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

// The README hero's task: one failing test that a small, honest fix makes pass.
// The review should then name what the tests still do not cover (letters with no
// decomposed form, such as ß, ø and æ).
export const HERO_WORKSPACE_NAME = 'slugify'
export const HERO_PROMPT = 'Make the failing test pass without changing the tests.'
export const HERO_QUESTION = 'What did this run prove, and what is still untested?'
export const HERO_SWITCH_PROMPT = 'Fix the gap the review found, with a test.'
export const HERO_TEST_COUNT = 6

/** The hero profile. It leaves out reasoningEffort because the switch clip reuses it on Codex. */
export function heroProfile(runner, model, maxTotalOutputTokens) {
  return Object.freeze({
    name: 'Coding agent',
    description: 'Fixes code and proves it with tests.',
    harness: runner,
    model: Object.freeze({
      default: model,
      ...(maxTotalOutputTokens === undefined ? {} : { maxTotalOutputTokens }),
    }),
    prompt: Object.freeze({
      instructions: Object.freeze([
        'The code is in src/slugify.js and the tests are in test/slugify.test.js; read those two files with the Read tool before changing anything.',
        'Make the smallest complete change.',
        'Run the tests with plain `npm test`, one command with nothing chained or piped.',
        'Write no text until the tests pass; then reply in one sentence of at most 30 words.',
      ]),
    }),
  })
}

const SOURCE = [
  'export function slugify(text) {',
  '  return text',
  '    .toLowerCase()',
  "    .replace(/[^a-z0-9]+/g, '-')",
  "    .replace(/^-+|-+$/g, '')",
  '}',
  '',
].join('\n')

export const HERO_TEST_CASES = Object.freeze([
  ['joins words with a dash', 'Hello world', 'hello-world'],
  ['lowercases', 'Ship It', 'ship-it'],
  ['collapses punctuation', 'a -- b!!', 'a-b'],
  ['trims dashes', '  --hi--  ', 'hi'],
  ['keeps digits', 'Top 10 tips', 'top-10-tips'],
  ['removes accents', 'Crème brûlée', 'creme-brulee'],
])

export function heroTestBlock([name, input, expected]) {
  return [
    `test(${JSON.stringify(name).replaceAll('"', "'")}, () => {`,
    `  assert.equal(slugify(${JSON.stringify(input).replaceAll('"', "'")}), ${JSON.stringify(expected).replaceAll('"', "'")})`,
    '})',
  ].join('\n')
}

const TESTS = [
  "import assert from 'node:assert/strict'",
  "import test from 'node:test'",
  "import { slugify } from '../src/slugify.js'",
  '',
  HERO_TEST_CASES.map(heroTestBlock).join('\n\n'),
  '',
].join('\n')

// Claude Code reads the workspace's own .claude/settings.json through CLI Bridge, so
// the take never shows a permission prompt for the edits and test runs it needs.
const CLAUDE_SETTINGS = {
  permissions: {
    defaultMode: 'acceptEdits',
    allow: ['Bash(npm test)', 'Bash(npm test:*)', 'Bash(node --test:*)'],
  },
}

// The fixture repository is isolated from the host's git configuration and hooks.
const FIXTURE_GIT_ENVIRONMENT = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
}

async function git(workspace, args) {
  await run(
    'git',
    ['-c', 'user.name=demo', '-c', 'user.email=demo@example.invalid', '-C', workspace, ...args],
    { env: FIXTURE_GIT_ENVIRONMENT, timeout: 10_000 },
  )
}

/** Creates the hero repository and its profile under `root`; returns their paths. */
export async function createHeroWorkspace(root, profile) {
  const workspace = join(root, HERO_WORKSPACE_NAME)
  await Promise.all(
    ['src', 'test', '.claude'].map((name) =>
      mkdir(join(workspace, name), { recursive: true, mode: 0o700 }),
    ),
  )
  const profilePath = join(workspace, 'braid.profile.json')
  await Promise.all([
    writeFile(
      join(workspace, 'package.json'),
      `${JSON.stringify(
        { name: 'slugify', private: true, type: 'module', scripts: { test: 'node --test' } },
        null,
        2,
      )}\n`,
    ),
    writeFile(join(workspace, 'src', 'slugify.js'), SOURCE),
    writeFile(join(workspace, 'test', 'slugify.test.js'), TESTS),
    writeFile(
      join(workspace, '.claude', 'settings.json'),
      `${JSON.stringify(CLAUDE_SETTINGS, null, 2)}\n`,
    ),
    writeFile(join(workspace, '.gitignore'), '.braid/\nbraid.profile.json\n'),
    writeFile(profilePath, `${JSON.stringify(profile, null, 2)}\n`),
  ])
  await git(workspace, ['init', '-q', '-b', 'main'])
  await git(workspace, ['add', '.'])
  await git(workspace, ['commit', '-q', '-m', 'slugify with tests'])
  return { workspace, profilePath, testSha256: sha256(TESTS) }
}

/** Copies a workspace for the hidden warm-up so nothing from it reaches the take. */
export async function copyWorkspace(workspace, destination) {
  await cp(workspace, destination, { recursive: true })
  return destination
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

export async function readTestFile(workspace) {
  return readFile(join(workspace, 'test', 'slugify.test.js'), 'utf8')
}
