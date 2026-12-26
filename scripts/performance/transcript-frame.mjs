#!/usr/bin/env node
// What one screen frame costs while the last answer grows, and which functions hold the time.
//
//   node scripts/performance/transcript-frame.mjs [--messages 40,400] [--frames 60]
//
// It needs the compiled tests: `pnpm exec tsc -p tsconfig.test.json --outDir .test-dist-screen-lag`.
// No process, journal or terminal runs here; `screen-lag.mjs` measures those together. A frame has
// three parts: `project` builds the view model from a state whose last message grew, `components`
// fills the transcript from it, and `render` makes the lines. `unchanged` renders once more with
// nothing new and the rows set again, as a key press does. Braid shows the newest 200 messages of a longer conversation.
import { Session } from 'node:inspector/promises'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const compiled = resolve(
  fileURLToPath(new URL('../../.test-dist-screen-lag/src/', import.meta.url)),
)
const load = (path) => import(pathToFileURL(resolve(compiled, path)))
const { createBraidApplication } = await load('app/composition.js')
const { buildBraidViewModel } = await load('adapters/tui/ui-view-model.js')
const { settle } = await load('domain/settled-records.js')
const { TranscriptView } = await load('views/tui/transcript.js')
const { createBraidTheme } = await load('views/tui/theme.js')

const { values: options } = parseArgs({
  options: {
    messages: { type: 'string', default: '40,400' },
    frames: { type: 'string', default: '60' },
  },
})
const frames = Number(options.frames)
const sizes = options.messages.split(',').map(Number)
if (![frames, ...sizes].every((value) => Number.isInteger(value) && value >= 2))
  throw new Error('--messages and --frames take whole numbers from 2')

const SENTENCE = 'The parser reads **each file** and then checks its `result` before moving on. '
const ANSWER = `${SENTENCE.repeat(5)}\n\n- first ${SENTENCE}\n- second ${SENTENCE}\n\n\`\`\`ts\nconst value = await read(path)\nreturn value.trim()\n\`\`\`\n\n${SENTENCE.repeat(4)}`

const app = createBraidApplication({ fixture: 'deterministic' })
app.initialize('/workspace')
await app.send({ operationId: 'op-transcript-frame', text: 'start' }).completion
const seed = app.state()
await app.close()
const question = seed.messages.find((message) => message.role === 'user')
const answer = seed.messages.find((message) => message.role === 'assistant')

function conversation(size) {
  const messages = Array.from({ length: size }, (_, index) => {
    const last = index === size - 1
    if (index % 2 === 0 && !last)
      return { ...question, id: `message-frame-${index}`, text: `Question ${index}: ${SENTENCE}` }
    const id = `message-frame-${index}`
    return {
      ...answer,
      id,
      text: ANSWER,
      ...(last ? { status: 'streaming', complete: false } : {}),
      parts: [
        { id: `${id}:thought`, kind: 'reasoning', text: SENTENCE.repeat(4), status: 'complete' },
        ...Array.from({ length: 3 }, (_, tool) => ({
          id: `${id}:tool-${tool}`,
          kind: 'tool-result',
          toolName: 'Bash',
          status: 'complete',
          input: { command: `ls ${tool}` },
          result: SENTENCE.repeat(20),
        })),
        { id: `${id}:text`, kind: 'text', text: ANSWER },
      ],
    }
  })
  return { ...seed, messages }
}

/** The same state after one more event: a new last message, every other record as it was. */
function grown(state) {
  const last = state.messages.at(-1)
  const text = `${last.text}${SENTENCE}`
  const parts = [...last.parts.slice(0, -1), { ...last.parts.at(-1), text }]
  return { ...state, messages: [...state.messages.slice(0, -1), { ...last, text, parts }] }
}

const quantile = (values, share) => {
  const sorted = [...values].sort((left, right) => left - right)
  return Number(sorted[Math.floor(share * (sorted.length - 1))].toFixed(2))
}

function topFunctions(profile) {
  const nodes = new Map(profile.nodes.map((node) => [node.id, node]))
  const parents = new Map()
  for (const node of profile.nodes)
    for (const child of node.children ?? []) parents.set(child, node.id)
  const label = ({ functionName, url }) =>
    `${functionName || '(anonymous)'} ${url.split('/').slice(-1)[0]}`
  const own = new Map()
  const withCallees = new Map()
  const add = (map, name, ms) => map.set(name, (map.get(name) ?? 0) + ms)
  profile.samples.forEach((id, index) => {
    const ms = (profile.timeDeltas[index] ?? 0) / 1_000 / frames
    const seen = new Set()
    for (let at = id; at !== undefined; at = parents.get(at)) {
      const name = label(nodes.get(at).callFrame)
      if (at === id) add(own, name, ms)
      if (!seen.has(name)) add(withCallees, name, ms)
      seen.add(name)
    }
  })
  const top = (map, size) =>
    [...map]
      .sort((left, right) => right[1] - left[1])
      .slice(0, size)
      .map(([name, ms]) => `${name} ${ms.toFixed(2)}`)
  return { ownMsPerFrame: top(own, 25), withCalleesMsPerFrame: top(withCallees, 45) }
}

const session = new Session()
session.connect()
await session.post('Profiler.enable')
for (const size of sizes) {
  const transcript = new TranscriptView(createBraidTheme(true))
  transcript.setViewportRows(30)
  // As the reducer leaves it: every record is settled.
  let state = settle(conversation(size))
  const times = { project: [], components: [], render: [], unchanged: [] }
  const timed = (name, action) => {
    const from = performance.now()
    const value = action()
    times[name].push(performance.now() - from)
    return value
  }
  const frame = () => {
    state = settle(grown(state))
    const view = timed('project', () => buildBraidViewModel(state))
    timed('components', () => transcript.setView(view))
    timed('render', () => transcript.render(120))
    timed('unchanged', () => {
      transcript.setViewportRows(30)
      return transcript.render(120)
    })
    return view
  }
  for (let index = 0; index < 20; index += 1) frame()
  for (const values of Object.values(times)) values.length = 0
  await session.post('Profiler.start')
  let view
  for (let index = 0; index < frames; index += 1) view = frame()
  const { profile } = await session.post('Profiler.stop')
  process.stdout.write(
    `TRANSCRIPT_FRAME ${JSON.stringify({
      messages: size,
      shown: view.messages.length,
      frames,
      msPerFrame: Object.fromEntries(
        Object.entries(times).map(([name, values]) => [
          name,
          { p50: quantile(values, 0.5), p95: quantile(values, 0.95) },
        ]),
      ),
      ...topFunctions(profile),
    })}\n`,
  )
}
session.disconnect()
