import { CAPABILITIES, PLACES, ROUTES, RUNNERS, cellId } from './capability-catalog.mjs'

const REASON_CODES = Object.freeze({
  'assertion-failed': 'fail',
  'not-drivable': 'nd',
  unavailable: 'un',
  'not-native': 'nn',
  error: 'err',
})

function emptyCount() {
  return { green: 0, red: 0, blocked: 0, total: 0 }
}

function add(counts, key, status) {
  counts[key] ??= emptyCount()
  counts[key][status] += 1
  counts[key].total += 1
}

/** Green, red and blocked counts overall and per runner, place and route. */
export function summarize(cells) {
  const summary = { all: emptyCount(), runner: {}, place: {}, route: {}, group: {} }
  for (const cell of cells) {
    summary.all[cell.status] += 1
    summary.all.total += 1
    add(summary.runner, cell.runner, cell.status)
    add(summary.place, cell.place, cell.status)
    add(summary.route, cell.route, cell.status)
    add(summary.group, `${cell.runner}/${cell.place}/${cell.route}`, cell.status)
  }
  return summary
}

function symbol(cell) {
  if (cell === undefined) return '·'
  if (cell.status === 'green') return 'G'
  if (cell.status === 'blocked') return 'B'
  return `R ${REASON_CODES[cell.reason] ?? cell.reason}`
}

function countRow(label, counts) {
  return `| ${label} | ${counts.green} | ${counts.red} | ${counts.blocked} | ${counts.total} |`
}

function escapeCell(text) {
  return String(text ?? '')
    .replaceAll('|', '\\|')
    .replaceAll('\n', ' ')
}

/** The matrix as Markdown: counts, one row per capability, then every red cell with its assertion and owner. */
export function renderMarkdown(run) {
  const byId = new Map(run.cells.map((cell) => [cell.id, cell]))
  const summary = summarize(run.cells)
  const columns = RUNNERS.flatMap((runner) =>
    PLACES.flatMap((place) => ROUTES.map((route) => ({ runner, place, route }))),
  )
  const lines = [
    `# Braid capability matrix ${run.runId}`,
    '',
    run.composed === true
      ? `Composed from ${run.sources.length} runs (${run.sources.map((source) => source.runId).join(', ')}): each cell shows its newest result.`
      : `Braid ${run.braid?.version ?? 'unknown'} at ${run.braid?.sha ?? 'unknown'}; provider ${run.provider?.version ?? 'unknown'}; Bridge ${run.bridge?.identity ?? 'not reached'}.`,
    `Started ${run.startedAt}, finished ${run.finishedAt}. Cells in this run: ${summary.all.total} of ${CAPABILITIES.length * columns.length}.`,
    '',
    `**${summary.all.green} green, ${summary.all.red} red, ${summary.all.blocked} blocked.**`,
    '',
    '| Group | Green | Red | Blocked | Cells |',
    '|---|---|---|---|---|',
    ...Object.entries(summary.runner).map(([key, counts]) => countRow(`runner ${key}`, counts)),
    ...Object.entries(summary.place).map(([key, counts]) => countRow(`place ${key}`, counts)),
    ...Object.entries(summary.route).map(([key, counts]) => countRow(`route ${key}`, counts)),
    ...Object.entries(summary.group).map(([key, counts]) => countRow(key, counts)),
    '',
    'Legend: G green; R red with `fail` (assertion failed), `nd` (not drivable), `un` (unavailable), `nn` (the runner has no such capability), `err` (probe error); B blocked; · not in this run.',
    'Columns: place.route, with b = bridge, s = sandbox, st = structured, te = terminal.',
    '',
    `| Capability | ${columns.map(({ runner, place, route }) => `${runner} ${place[0]}.${route.slice(0, 2)}`).join(' | ')} |`,
    `|---|${columns.map(() => '---').join('|')}|`,
    ...CAPABILITIES.map(
      (entry) =>
        `| ${entry.id} | ${columns
          .map(({ runner, place, route }) =>
            symbol(byId.get(cellId(entry.id, runner, place, route))),
          )
          .join(' | ')} |`,
    ),
    '',
  ]
  const notGreen = run.cells.filter((cell) => cell.status !== 'green')
  if (notGreen.length > 0) {
    lines.push('## Cells that are not green', '')
    const owners = [...new Set(notGreen.map((cell) => cell.owner ?? 'lead'))].sort()
    for (const owner of owners) {
      const owned = notGreen.filter((cell) => (cell.owner ?? 'lead') === owner)
      lines.push(
        `### ${owner} (${owned.length})`,
        '',
        '| Cell | Status | Failing assertion | What was observed |',
        '|---|---|---|---|',
      )
      for (const cell of owned) {
        lines.push(
          `| \`${cell.id}\` | ${cell.status} ${escapeCell(cell.reason)} | ${escapeCell(cell.assertion)} | ${escapeCell(
            cell.failure === undefined ? '' : `${cell.failure.code}: ${cell.failure.message}`,
          )} |`,
        )
      }
      lines.push('')
    }
  }
  return `${lines.join('\n')}\n`
}
