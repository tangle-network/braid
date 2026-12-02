// Honest cutting: typing, pauses and keypresses keep real time; only the waits
// between an agent's outputs are shortened, and every output is kept in order.
// The clock in the title strip always shows real elapsed time, so it is the only
// speed label. Usage: node scripts/live-demo/retime.mjs <raw.cast> [--report-only]
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import xterm from '@xterm/headless'

import { loadBrandPalette, truecolor } from './palette.mjs'
import { assertPublicCapture, presentableFrameProblems } from './public-safety.mjs'

const GAP_CAP_SECONDS = 0.12
const HERO_LEAD_IN_SECONDS = 1.0
const HERO_END_HOLD_SECONDS = 4.0
const CLIP_END_HOLD_SECONDS = 1.5
// Output-time budget for each cut segment, named by its marker label.
export const CUT_BUDGETS = Object.freeze({
  agent: 5.6,
  review: 0.5,
  'switch-agent': 3.0,
})
const WORKSPACE_TITLE = 'slugify'

export function parseCast(text) {
  const [headerLine, ...lines] = text.split('\n').filter((line) => line.length > 0)
  return { header: JSON.parse(headerLine), events: lines.map((line) => JSON.parse(line)) }
}

function markerTime(events, label) {
  const event = events.find((candidate) => candidate[1] === 'm' && candidate[2] === label)
  if (event === undefined) throw new Error(`The raw cast has no ${label} marker`)
  return event[0]
}

function cutSegments(events, start, end) {
  const segments = []
  for (const [time, kind, label] of events) {
    if (kind !== 'm' || !label.startsWith('cut:start:')) continue
    if (time < start || time > end) continue
    const name = label.slice('cut:start:'.length)
    const budget = CUT_BUDGETS[name]
    if (budget === undefined) throw new Error(`No output budget for cut ${name}`)
    segments.push({ name, start: time, end: markerTime(events, `cut:end:${name}`), budget })
  }
  return segments
}

function segmentFor(segments, from, to) {
  return segments.find((segment) => from >= segment.start && to <= segment.end)
}

/**
 * Maps one window of the raw cast onto output time. Output events before the window
 * land at time 0, so the first frame shows the screen as it stood at the window start.
 */
export function retimeWindow(events, { start, end, t0, endHold }) {
  const segments = cutSegments(events, start, end)
  const inside = events.filter(([time]) => time >= start && time <= end)
  for (const segment of segments) {
    let capped = 0
    let previous = segment.start
    for (const [time] of inside) {
      if (time <= segment.start || time > segment.end) continue
      capped += Math.min(time - previous, GAP_CAP_SECONDS)
      previous = time
    }
    segment.realSeconds = segment.end - segment.start
    segment.scale = capped > segment.budget ? segment.budget / capped : 1
    segment.outputSeconds = Math.min(capped, segment.budget)
  }
  const output = []
  const markers = {}
  for (const [time, kind, data] of events) {
    if (time >= start) break
    if (kind === 'o') output.push({ at: 0, real: time, data })
  }
  let previous = start
  let at = 0
  for (const [time, kind, data] of inside) {
    const gap = time - previous
    const segment = segmentFor(segments, previous, time)
    at += segment === undefined ? gap : Math.min(gap, GAP_CAP_SECONDS) * segment.scale
    previous = time
    if (kind === 'o') output.push({ at, real: time, data })
    else if (kind === 'm') markers[data] = Number(at.toFixed(3))
  }
  const finalAt = at + endHold
  return {
    output,
    markers,
    duration: Number(finalAt.toFixed(3)),
    segments: segments.map(({ name, realSeconds, outputSeconds }) => ({
      name,
      realSeconds: Number(realSeconds.toFixed(3)),
      outputSeconds: Number(outputSeconds.toFixed(3)),
    })),
    clock: (real) => clockLabel(real - t0),
    finalAt,
  }
}

export function clockLabel(seconds) {
  const whole = Math.max(0, Math.floor(seconds))
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`
}

function castText(width, height, events) {
  return [
    JSON.stringify({ version: 2, width, height }),
    ...events.map(([at, kind, data]) => JSON.stringify([Number(at.toFixed(6)), kind, data])),
    '',
  ].join('\n')
}

// agg drops an empty event, so the end hold is an attribute reset that draws nothing.
const HOLD_EVENT = '\u001b[0m'

function mainCast(width, height, window) {
  return castText(width, height, [
    ...window.output.map(({ at, data }) => [at, 'o', data]),
    [window.finalAt, 'o', HOLD_EVENT],
  ])
}

function stripCast(width, window, palette) {
  const events = []
  let shown
  const line = (label) =>
    `\u001b[?25l\u001b[H\u001b[2K  ${WORKSPACE_TITLE}\u001b[1;${width - 1 - label.length}H${truecolor(palette.inkMuted)}${label}\u001b[0m`
  for (const { at, real } of [{ at: 0, real: -Infinity }, ...window.output]) {
    const label = window.clock(real)
    if (label === shown) continue
    shown = label
    events.push([at, 'o', line(label)])
  }
  events.push([window.finalAt, 'o', HOLD_EVENT])
  return castText(width, 1, events)
}

/** Replays a cast through a headless terminal and checks every distinct screen. */
export async function guardFrames(castTextValue, label) {
  const { header, events } = parseCast(castTextValue)
  const terminal = new xterm.Terminal({
    cols: header.width,
    rows: header.height,
    allowProposedApi: true,
  })
  const failures = []
  const seen = new Set()
  let frames = 0
  // A screen replaced at the same instant is never displayed (a clip replays its earlier
  // output at time 0); check each screen as it stands after the last write at its time.
  const output = events.filter(([, kind, data]) => kind === 'o' && data.length > 0)
  try {
    for (const [index, [at, , data]] of output.entries()) {
      await new Promise((resolveWrite) => terminal.write(data, resolveWrite))
      if (output[index + 1]?.[0] === at) continue
      const buffer = terminal.buffer.active
      const screen = Array.from(
        { length: header.height },
        (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '',
      ).join('\n')
      if (seen.has(screen)) continue
      seen.add(screen)
      frames += 1
      const problems = presentableFrameProblems(screen)
      try {
        assertPublicCapture(screen)
      } catch (error) {
        problems.push(`public capture: ${error.message.split('\n')[0]}`)
      }
      if (problems.length > 0) failures.push({ cast: label, at, problems, screen })
    }
  } finally {
    terminal.dispose()
  }
  return { cast: label, frames, failures }
}

export async function retime(rawCastPath, { reportOnly = false } = {}) {
  const root = dirname(resolve(rawCastPath))
  const { header, events } = parseCast(await readFile(rawCastPath, 'utf8'))
  const palette = await loadBrandPalette()
  const width = header.width
  const height = header.height
  const firstInput = events.find((event) => event[1] === 'i')
  if (firstInput === undefined) throw new Error('The raw cast has no keystroke')
  const heroEnd = markerTime(events, 'hero:end')
  const windows = {
    hero: retimeWindow(events, {
      start: firstInput[0] - HERO_LEAD_IN_SECONDS,
      end: heroEnd,
      t0: firstInput[0],
      endHold: HERO_END_HOLD_SECONDS,
    }),
  }
  for (const [, kind, label] of events) {
    if (kind !== 'm' || !label.startsWith('clip:start:')) continue
    const name = label.slice('clip:start:'.length)
    const start = markerTime(events, label)
    const end = markerTime(events, `clip:end:${name}`)
    const clipInput = events.find((event) => event[1] === 'i' && event[0] >= start)
    windows[name] = retimeWindow(events, {
      start,
      end,
      t0: clipInput?.[0] ?? start,
      endHold: CLIP_END_HOLD_SECONDS,
    })
  }
  await mkdir(join(root, 'clips'), { recursive: true })
  const outputs = {}
  const guard = []
  for (const [name, window] of Object.entries(windows)) {
    const base = name === 'hero' ? join(root, 'hero') : join(root, 'clips', name)
    const cast = mainCast(width, height, window)
    await writeFile(`${base}.cast`, cast)
    await writeFile(`${base}-strip.cast`, stripCast(width, window, palette))
    outputs[name] = {
      cast: `${base}.cast`,
      strip: `${base}-strip.cast`,
      duration: window.duration,
      markers: window.markers,
      segments: window.segments,
    }
    guard.push(await guardFrames(cast, name))
  }
  const failures = guard.flatMap((result) => result.failures)
  const report = {
    status: failures.length === 0 ? 'passed' : reportOnly ? 'reported' : 'failed',
    casts: guard.map(({ cast, frames, failures: castFailures }) => ({
      cast,
      frames,
      failedFrames: castFailures.length,
    })),
    problems: summarize(failures),
    failures: failures.slice(0, 40),
  }
  await writeFile(join(root, 'guard.json'), `${JSON.stringify(report, null, 2)}\n`)
  await writeFile(join(root, 'timeline.json'), `${JSON.stringify(outputs, null, 2)}\n`)
  if (failures.length > 0 && !reportOnly)
    throw new Error(
      `The frame guard refused ${failures.length} frame(s); see ${join(root, 'guard.json')}:\n${report.problems.slice(0, 12).join('\n')}`,
    )
  return { outputs, report }
}

function summarize(failures) {
  const counts = new Map()
  for (const failure of failures)
    for (const problem of failure.problems) counts.set(problem, (counts.get(problem) ?? 0) + 1)
  return [...counts.entries()]
    .sort((left, right) => right[1] - left[1])
    .map(([problem, count]) => `${count} frame(s): ${problem}`)
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const rawCastPath = args.find((arg) => !arg.startsWith('--'))
  if (rawCastPath === undefined) throw new Error('usage: retime.mjs <raw.cast> [--report-only]')
  const { outputs, report } = await retime(rawCastPath, {
    reportOnly: args.includes('--report-only'),
  })
  process.stdout.write(
    `${JSON.stringify({ guard: report.status, casts: report.casts, problems: report.problems.slice(0, 20), durations: Object.fromEntries(Object.entries(outputs).map(([name, value]) => [name, value.duration])) }, null, 2)}\n`,
  )
}
