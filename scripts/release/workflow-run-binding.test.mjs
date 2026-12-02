import { strict as assert } from 'node:assert'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// The real verifier, run as the release workflows run it, against a local Actions API and a
// real git checkout: main is A then B, and C is a commit beside main that contains A.
const verifier = fileURLToPath(new URL('./verify-workflow-run.mjs', import.meta.url))
const WORKFLOW = '.github/workflows/release.yml'
const VERSION = '9.9.9'

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
}

// Plumbing only: no commit or checkout hook of the host runs for this fixture history.
function commit(cwd, message, parent) {
  const tree = execFileSync('git', ['-C', cwd, 'hash-object', '-t', 'tree', '-w', '--stdin'], {
    encoding: 'utf8',
    input: '',
  }).trim()
  return git(cwd, 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message)
}

const detach = (cwd, sha) => git(cwd, 'update-ref', '--no-deref', 'HEAD', sha)

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

async function endorse(root, { checkout, key, commit: endorsed }) {
  const endorsement = join(root, 'endorsement/candidate')
  await mkdir(join(root, 'candidate'), { recursive: true })
  await mkdir(endorsement, { recursive: true })
  const archive = Buffer.from('candidate archive bytes')
  await writeFile(join(root, 'candidate/braid.tgz'), archive)
  const index = `${sha256(archive)}  candidate/braid.tgz\n`
  await writeFile(join(endorsement, 'files.sha256'), index)
  const statement = [
    'schema=braid.release-endorsement.v1',
    'phase=candidate',
    'repository=tangle-network/braid',
    `commit=${endorsed}`,
    `version=${VERSION}`,
    `index_sha256=${sha256(index)}`,
    '',
  ].join('\n')
  await writeFile(join(endorsement, 'statement.txt'), statement)
  await copyFile(
    join(checkout, 'release/endorsement-public-key.pem'),
    join(endorsement, 'public-key.pem'),
  )
  execFileSync('openssl', [
    'pkeyutl',
    '-sign',
    '-rawin',
    '-inkey',
    key,
    '-in',
    join(endorsement, 'statement.txt'),
    '-out',
    join(endorsement, 'signature.bin'),
  ])
}

test('a release run binds to an older main commit and refuses every other binding', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'braid-run-binding-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout')
  await mkdir(join(checkout, 'release'), { recursive: true })
  git(checkout, 'init', '-q', '-b', 'main')
  git(checkout, 'config', 'user.email', 'release@test.invalid')
  git(checkout, 'config', 'user.name', 'Release test')
  const key = join(root, 'key.pem')
  execFileSync('openssl', ['genpkey', '-algorithm', 'ed25519', '-out', key])
  execFileSync('openssl', [
    'pkey',
    '-in',
    key,
    '-pubout',
    '-out',
    join(checkout, 'release/endorsement-public-key.pem'),
  ])
  const a = commit(checkout, 'A')
  const b = commit(checkout, 'B', a)
  const c = commit(checkout, 'C', a)
  git(checkout, 'update-ref', 'refs/remotes/origin/main', b)
  detach(checkout, a)

  const endorsedA = join(root, 'endorsed-a')
  const endorsedB = join(root, 'endorsed-b')
  await endorse(endorsedA, { checkout, key, commit: a })
  await endorse(endorsedB, { checkout, key, commit: b })

  let served
  const server = createServer((request, response) => {
    if (request.url !== '/repos/tangle-network/braid/actions/runs/7') {
      response.writeHead(404).end()
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(served))
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => server.close())
  const api = `http://127.0.0.1:${server.address().port}`

  const run = (overrides) => ({
    path: WORKFLOW,
    event: 'workflow_dispatch',
    head_branch: 'main',
    head_sha: b,
    status: 'completed',
    conclusion: 'success',
    display_title: `Release ${a}`,
    ...overrides,
  })
  async function verify(runRecord, { endorsedRoot = endorsedA, expected = a } = {}) {
    served = runRecord
    const child = spawn(process.execPath, [verifier], {
      env: {
        PATH: process.env.PATH,
        GITHUB_API_URL: api,
        GITHUB_REPOSITORY: 'tangle-network/braid',
        GH_TOKEN: 'local-test-token',
        BRAID_RELEASE_RUN_ID: '7',
        BRAID_RELEASE_EXPECT_WORKFLOW: WORKFLOW,
        BRAID_RELEASE_EXPECT_COMMIT: expected,
        BRAID_RELEASE_EXPECT_BRANCH: 'main',
        BRAID_RELEASE_CHECKOUT: checkout,
        BRAID_RELEASE_ENDORSED_ROOT: endorsedRoot,
        BRAID_RELEASE_EXPECT_VERSION: VERSION,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk) => (output += chunk))
    child.stderr.on('data', (chunk) => (output += chunk))
    const code = await new Promise((done) => child.on('close', done))
    return { code, output }
  }
  const refused = async (label, runRecord, pattern, options) => {
    const result = await verify(runRecord, options)
    assert.notEqual(result.code, 0, `${label} was accepted:\n${result.output}`)
    assert.match(result.output, pattern, label)
  }

  const accepted = await verify(run())
  assert.equal(accepted.code, 0, `an older main commit was refused:\n${accepted.output}`)
  assert.match(accepted.output, new RegExp(`for ${a} \\(head ${b} on main\\)`))

  await refused('a head beside main', run({ head_sha: c }), /head is not on main/)
  detach(checkout, b)
  await refused(
    'a head before the commit',
    run({ head_sha: a, display_title: `Release ${b}` }),
    /does not contain the candidate commit/,
    { endorsedRoot: endorsedB, expected: b },
  )
  detach(checkout, a)
  await refused('a run named for another commit', run({ display_title: `Release ${b}` }), /name/)
  await refused('an endorsement for another commit', run(), /Endorsement statement differs/, {
    endorsedRoot: endorsedB,
  })
  await refused('a run on another ref', run({ head_branch: 'side' }), /protected main branch/)
})
