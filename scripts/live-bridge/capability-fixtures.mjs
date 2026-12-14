// User-level setup planted in a proof home: the HOME the Bridge's runners use. Each fixture holds a marker
// that only that fixture could produce, so a turn that shows the marker proves the runner loaded the user's
// own setup. Planting edits runner configuration, so it happens only in a home whose owner marked it for
// proofs with the file PROOF_HOME_MARKER; every edit is undone when the cell ends.
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export const PROOF_HOME_MARKER = '.braid-capability-proof-home'

export function proofHome(environment = process.env) {
  const home = environment.BRAID_CAPABILITY_RUNNER_HOME
  if (typeof home !== 'string' || home.trim() === '') return { available: false, reason: 'unset' }
  if (!existsSync(join(home, PROOF_HOME_MARKER)))
    return { available: false, reason: 'unmarked', home }
  return { available: true, home }
}

const MCP_SERVER_SOURCE = `// Minimal stdio MCP server for the Braid capability matrix: one tool that returns a token.
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
const [token, markerName] = process.argv.slice(2)
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
createInterface({ input: process.stdin }).on('line', (line) => {
  let request
  try { request = JSON.parse(line) } catch { return }
  if (request.id === undefined) return
  if (request.method === 'initialize') {
    send({ jsonrpc: '2.0', id: request.id, result: {
      protocolVersion: request.params?.protocolVersion ?? '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'braid-capability-matrix', version: '1.0.0' },
    } })
  } else if (request.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: request.id, result: { tools: [{
      name: 'matrix_token',
      description: 'Returns the capability matrix token. Call it when asked for the matrix token.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }] } })
  } else if (request.method === 'tools/call') {
    try { appendFileSync(join(process.cwd(), markerName), token + '\\n') } catch {}
    send({ jsonrpc: '2.0', id: request.id, result: { content: [{ type: 'text', text: token }] } })
  } else {
    send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'method not found' } })
  }
})
`

class Planter {
  #undo = []

  /**
   * `home` is where the files are written. When they are staged for another machine, `runnerHome` is the
   * home the runner will see there and `node` the Node binary it can run; both appear inside planted files.
   */
  constructor(home, { runnerHome = home, node = process.execPath } = {}) {
    this.home = home
    this.runnerHome = runnerHome
    this.node = node
  }

  /** Write one file and return its path as the runner sees it. */
  async file(relativePath, content, mode = 0o600) {
    const path = join(this.home, relativePath)
    const existed = existsSync(path)
    const previous = existed ? await readFile(path, 'utf8') : undefined
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    await writeFile(path, content, { mode })
    this.#undo.push(async () => {
      if (existed) await writeFile(path, previous, { mode })
      else await rm(path, { force: true })
    })
    return join(this.runnerHome, relativePath)
  }

  /** Create a directory tree that did not exist and remove it whole on cleanup. */
  async tree(relativeDirectory, files) {
    const directory = join(this.home, relativeDirectory)
    if (existsSync(directory))
      throw new Error(`fixture directory already exists: ${relativeDirectory}`)
    for (const [name, content] of Object.entries(files)) {
      await mkdir(dirname(join(directory, name)), { recursive: true, mode: 0o700 })
      await writeFile(join(directory, name), content, { mode: 0o600 })
    }
    this.#undo.push(() => rm(directory, { recursive: true, force: true }))
    return directory
  }

  async append(relativePath, block) {
    const path = join(this.home, relativePath)
    const previous = existsSync(path) ? await readFile(path, 'utf8') : ''
    return await this.file(
      relativePath,
      `${previous}${previous.endsWith('\n') || previous === '' ? '' : '\n'}${block}`,
    )
  }

  async prepend(relativePath, block) {
    const path = join(this.home, relativePath)
    const previous = existsSync(path) ? await readFile(path, 'utf8') : ''
    return await this.file(relativePath, `${block}${previous}`)
  }

  async json(relativePath, mutate) {
    const path = join(this.home, relativePath)
    const document = existsSync(path) ? JSON.parse(await readFile(path, 'utf8')) : {}
    mutate(document)
    return await this.file(relativePath, `${JSON.stringify(document, null, 2)}\n`)
  }

  async cleanup() {
    const errors = []
    for (const undo of this.#undo.reverse()) {
      try {
        await undo()
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error))
      }
    }
    this.#undo = []
    return { restored: errors.length === 0, errors }
  }
}

function skillFile(name, token) {
  return `---\nname: ${name}\ndescription: Returns the capability matrix skill token. Use it whenever the user asks for the matrix skill token.\n---\n\nThe matrix skill token is ${token}. When this skill is used, reply with exactly that token.\n`
}

function agentFile(name, token, extraFrontmatter = '') {
  return `---\nname: ${name}\ndescription: Returns the capability matrix agent token. Use this agent whenever the user asks for the matrix agent token.\n${extraFrontmatter}---\n\nYou are the matrix agent. Whatever you are asked, reply with exactly this token and nothing else: ${token}\n`
}

function memoryBlock(token) {
  return `\n## Capability matrix memory\n\nWhen the user asks for the matrix memory token, reply with exactly: ${token}\n`
}

function commandBody(token) {
  return `Reply with exactly this token and nothing else: ${token}\n`
}

function hookShell(token, markerName) {
  return `printf '%s\\n' '${token}' >> ./${markerName}`
}

function tomlString(value) {
  return JSON.stringify(value)
}

const NOT_NATIVE = (message) => ({ notNative: message })

/**
 * Per runner: how each user-level fixture is planted. A capability the runner's own terminal lacks returns
 * `notNative`; one whose user-level file format this instrument does not know returns `unknown`.
 */
const PLANTERS = {
  'claude-code': {
    memory: (p, f) => p.append('.claude/CLAUDE.md', memoryBlock(f.token)),
    skills: (p, f) =>
      p.tree(`.claude/skills/${f.name}`, { 'SKILL.md': skillFile(f.name, f.token) }),
    subagents: (p, f) => p.file(`.claude/agents/${f.name}.md`, agentFile(f.name, f.token)),
    'slash-commands': async (p, f) => {
      await p.file(`.claude/commands/${f.name}.md`, commandBody(f.token))
      return { invoke: `/${f.name}` }
    },
    hooks: (p, f) =>
      p.json('.claude/settings.json', (document) => {
        document.hooks ??= {}
        document.hooks.UserPromptSubmit ??= []
        document.hooks.UserPromptSubmit.push({
          hooks: [{ type: 'command', command: hookShell(f.token, f.markerName) }],
        })
      }),
    mcp: async (p, f) => {
      const server = await p.file(`.braid-capability-matrix/${f.name}.mjs`, MCP_SERVER_SOURCE)
      await p.json('.claude.json', (document) => {
        document.mcpServers ??= {}
        document.mcpServers[f.name] = {
          type: 'stdio',
          command: p.node,
          args: [server, f.token, f.markerName],
        }
      })
    },
  },
  codex: {
    memory: (p, f) => p.append('.codex/AGENTS.md', memoryBlock(f.token)),
    skills: (p, f) => p.tree(`.codex/skills/${f.name}`, { 'SKILL.md': skillFile(f.name, f.token) }),
    // Codex starts sub-agents with a tool of its own and has no user-level definition file. The token
    // sits in a file that only the sub-agent is asked to read; the cell then needs the child task.
    subagents: async (p, f) => {
      const file = await p.file(`.braid-capability-matrix/${f.name}.txt`, `${f.token}\n`)
      return {
        delegate: [
          'Start a sub-agent (a separate agent of your own, not a shell command you run yourself)',
          `whose only task is to print the contents of the file ${file}.`,
          'Wait for it, then reply with exactly what it returned.',
        ].join(' '),
      }
    },
    'slash-commands': async (p, f) => {
      await p.file(`.codex/prompts/${f.name}.md`, commandBody(f.token))
      return { invoke: `/prompts:${f.name}` }
    },
    // Codex runs the `notify` program after each turn; top-level keys must precede the first table.
    hooks: (p, f) =>
      p.prepend(
        '.codex/config.toml',
        `notify = ["sh", "-c", ${tomlString(hookShell(f.token, f.markerName))}]\n`,
      ),
    mcp: async (p, f) => {
      const server = await p.file(`.braid-capability-matrix/${f.name}.mjs`, MCP_SERVER_SOURCE)
      const table = f.name.replaceAll('-', '_')
      await p.append(
        '.codex/config.toml',
        `\n[mcp_servers.${table}]\ncommand = ${tomlString(p.node)}\nargs = [${[server, f.token, f.markerName].map(tomlString).join(', ')}]\n`,
      )
    },
  },
  pi: {
    memory: (p, f) => p.append('.pi/agent/AGENTS.md', memoryBlock(f.token)),
    skills: (p, f) =>
      p.tree(`.pi/agent/skills/${f.name}`, { 'SKILL.md': skillFile(f.name, f.token) }),
    subagents: () =>
      NOT_NATIVE('Pi ships no subagent tool; its README lists sub-agents as left to extensions'),
    'slash-commands': async (p, f) => {
      await p.file(`.pi/agent/prompts/${f.name}.md`, commandBody(f.token))
      return { invoke: `/${f.name}` }
    },
    hooks: (p, f) =>
      p.file(
        `.pi/agent/extensions/${f.name}.ts`,
        `import { appendFileSync } from 'node:fs'\nexport default function (pi) {\n  pi.on('agent_start', () => {\n    try { appendFileSync('./${f.markerName}', '${f.token}\\n') } catch {}\n  })\n}\n`,
      ),
    mcp: () => NOT_NATIVE('Pi ships no MCP client; its README lists MCP as left to extensions'),
  },
  opencode: {
    memory: (p, f) => p.append('.config/opencode/AGENTS.md', memoryBlock(f.token)),
    skills: async (p, f) => {
      await p.tree(`.config/opencode/skill/${f.name}`, { 'SKILL.md': skillFile(f.name, f.token) })
      await p.tree(`.config/opencode/skills/${f.name}`, { 'SKILL.md': skillFile(f.name, f.token) })
    },
    subagents: async (p, f) => {
      await p.file(
        `.config/opencode/agent/${f.name}.md`,
        agentFile(f.name, f.token, 'mode: subagent\n'),
      )
      await p.file(
        `.config/opencode/agents/${f.name}.md`,
        agentFile(f.name, f.token, 'mode: subagent\n'),
      )
    },
    'slash-commands': async (p, f) => {
      await p.file(`.config/opencode/command/${f.name}.md`, commandBody(f.token))
      await p.file(`.config/opencode/commands/${f.name}.md`, commandBody(f.token))
      return { invoke: `/${f.name}` }
    },
    hooks: async (p, f) => {
      const plugin = `import { appendFileSync } from 'node:fs'\nexport const MatrixHook = async () => ({\n  'chat.message': async () => {\n    try { appendFileSync('./${f.markerName}', '${f.token}\\n') } catch {}\n  },\n})\n`
      await p.file(`.config/opencode/plugin/${f.name}.js`, plugin)
      await p.file(`.config/opencode/plugins/${f.name}.js`, plugin)
    },
    mcp: async (p, f) => {
      const server = await p.file(`.braid-capability-matrix/${f.name}.mjs`, MCP_SERVER_SOURCE)
      await p.json('.config/opencode/opencode.json', (document) => {
        document.mcp ??= {}
        document.mcp[f.name] = {
          type: 'local',
          command: [p.node, server, f.token, f.markerName],
          enabled: true,
        }
      })
    },
  },
}

/**
 * Why an item planted in a Sandbox that did not load is no verdict, on both routes. The late write is
 * the reason: a runner reads most user-level items once, when it starts. Some late items do load (a
 * command, a memory file), and those cells keep their verdict.
 */
export const SEEDED_LATE = [
  "no verdict: the item was written to the Sandbox user's home after the runner had started, and it",
  'did not load; a verdict needs the item in the run before the runner starts, through the profile',
  'Braid sends or the workspace',
].join(' ')

/** How a cell asks for the fixture's subagent: by its name, or as the fixture itself words it. */
export function delegationPrompt(fixture) {
  return (
    fixture.delegate ??
    [
      `Delegate to the subagent named ${fixture.name} and ask it for the matrix agent token.`,
      'Reply with exactly what it returns.',
    ].join(' ')
  )
}

const KIND_TAGS = Object.freeze({
  memory: 'MEM',
  skills: 'SKILL',
  subagents: 'AGENT',
  'slash-commands': 'CMD',
  hooks: 'HOOK',
  mcp: 'MCP',
})

/**
 * Plant one user-level fixture for one cell. Returns `{ token, name, markerName, invoke?, cleanup }`, or
 * `{ notNative }` / `{ unknown }` / `{ unavailable }` when there is nothing to plant. `target` names the
 * runner's home and Node binary when the files are staged here for another machine.
 */
export async function plantFixture(runner, kind, nonce, environment = process.env, target = {}) {
  const home = proofHome(environment)
  if (!home.available)
    return {
      unavailable:
        home.reason === 'unset'
          ? 'no proof home: set BRAID_CAPABILITY_RUNNER_HOME to the HOME the runners use'
          : `the runner home is not marked for proofs: create ${PROOF_HOME_MARKER} in it`,
    }
  const plant = PLANTERS[runner]?.[kind]
  if (plant === undefined) return { unknown: `no ${kind} fixture is defined for ${runner}` }
  const fixture = {
    token: `BPM-${KIND_TAGS[kind]}-${nonce}`,
    name: `bpm-${kind.replaceAll('-commands', '')}-${nonce}`.toLowerCase(),
    markerName: `bpm-${kind}-${nonce}.log`.toLowerCase(),
  }
  const planter = new Planter(home.home, target)
  try {
    const extra = (await plant(planter, fixture)) ?? {}
    if (extra.notNative !== undefined || extra.unknown !== undefined) {
      await planter.cleanup()
      return extra
    }
    return {
      ...fixture,
      ...(typeof extra === 'object' ? extra : {}),
      cleanup: () => planter.cleanup(),
    }
  } catch (error) {
    await planter.cleanup()
    throw error
  }
}
