import { matchesKey } from '@earendil-works/pi-tui'
import { effectiveElapsedMs, formatDuration } from '../shared/duration.js'
import type { BraidViewModel, EntityDetailView, GraphNodeView } from '../shared/models.js'
import { runnerDisplayName } from '../shared/runner-display-name.js'
import { sanitizeTerminalText } from '../shared/sanitize.js'
import {
  EntityBrowser,
  type EntityBrowserDocument,
  type EntityBrowserRow,
} from './entity-browser.js'
import { executionTargetFor, executionTargetForEntity } from './execution-target.js'
import type { BraidTheme } from './theme.js'

export interface GraphViewOptions {
  readonly view?: () => BraidViewModel
  readonly rows?: () => number
  readonly onClose?: () => void
  readonly selectedId?: string
  readonly notice?: () => string | undefined
  readonly onSelectWorker?: (workerId: string | undefined) => void
}

export class GraphView extends EntityBrowser {
  readonly #setStaticView: (view: BraidViewModel) => void
  readonly #view: () => BraidViewModel | undefined
  readonly #collapsed: Set<string>
  readonly #localNotice: { value: string | undefined }
  readonly #onSelectWorker: GraphViewOptions['onSelectWorker']
  readonly #details: { shown: boolean }

  constructor(theme: BraidTheme, options: GraphViewOptions = {}) {
    let staticView: BraidViewModel | undefined
    const collapsed = new Set<string>()
    const localNotice: { value: string | undefined } = { value: undefined }
    const details = { shown: false }
    const currentView = (): BraidViewModel | undefined => options.view?.() ?? staticView
    super(theme, {
      document: (selectedId) => {
        const view = currentView()
        const notice = [options.notice?.(), localNotice.value]
          .filter((value): value is string => value !== undefined)
          .join(' · ')
        return view === undefined
          ? emptyGraphDocument()
          : graphDocument(view, notice || undefined, collapsed, selectedId, details.shown)
      },
      rows: options.rows ?? (() => 12),
      onClose: options.onClose ?? (() => {}),
      ...(options.selectedId === undefined ? {} : { selectedId: options.selectedId }),
    })
    this.#setStaticView = (view) => {
      staticView = view
    }
    this.#view = currentView
    this.#collapsed = collapsed
    this.#localNotice = localNotice
    this.#onSelectWorker = options.onSelectWorker
    this.#details = details
  }

  setView(view: BraidViewModel): void {
    this.#setStaticView(view)
    this.selectId(`branch:${view.branch}`)
  }

  override handleInput(data: string): void {
    if (matchesKey(data, 'space') || data === ' ') {
      this.#toggleSelected()
      return
    }
    if (data.toLowerCase() === 'w') {
      this.#selectWaitingRun()
      return
    }
    if (data.toLowerCase() === 'd') {
      this.#toggleDetails()
      return
    }
    const previous = this.selectedId
    super.handleInput(data)
    if (this.selectedId !== previous)
      this.#onSelectWorker?.(
        this.selectedId?.startsWith('worker:') === true
          ? this.selectedId.slice('worker:'.length)
          : undefined,
      )
  }

  #toggleSelected(): void {
    const view = this.#view()
    const selectedId = this.selectedId
    if (view === undefined || selectedId === undefined) return
    const hasChildren = view.graph.some((node) => node.parentIds?.includes(selectedId) === true)
    if (!hasChildren) {
      this.#localNotice.value = 'The selected item has no descendants.'
      this.invalidate()
      return
    }
    if (this.#collapsed.has(selectedId)) this.#collapsed.delete(selectedId)
    else this.#collapsed.add(selectedId)
    this.#localNotice.value = undefined
    this.invalidate()
  }

  /** Shows or hides the runs, execution environments and relations behind each turn. */
  #toggleDetails(): void {
    const view = this.#view()
    this.#details.shown = !this.#details.shown
    const selectedId = this.selectedId
    if (view !== undefined && selectedId !== undefined && !this.#details.shown)
      this.selectId(shownRowId(view.graph, selectedId))
    this.#localNotice.value = undefined
    this.invalidate()
  }

  #selectWaitingRun(): void {
    const view = this.#view()
    if (view === undefined) return
    const visible = visibleGraphNodes(view.graph, this.#collapsed)
    const visibleIds = new Set(visible.map((node) => `${node.type}:${node.id}`))
    const interactionRun = view.interactions.find((interaction) =>
      visibleIds.has(`run:${interaction.runId}`),
    )?.runId
    const waitingRun = visible.find((node) => node.type === 'run' && node.status === 'waiting')?.id
    const runId = interactionRun ?? waitingRun
    if (runId !== undefined) {
      this.#localNotice.value = undefined
      this.selectId(this.#details.shown ? `run:${runId}` : shownRowId(view.graph, `run:${runId}`))
      return
    }

    const pendingRunId = view.interactions[0]?.runId
    const pendingIsFiltered =
      pendingRunId !== undefined &&
      !view.graph.some((node) => node.type === 'run' && node.id === pendingRunId)
    const hiddenWaiting = view.graph.some(
      (node) =>
        node.type === 'run' &&
        (node.status === 'waiting' || node.id === pendingRunId) &&
        !visibleIds.has(`run:${node.id}`),
    )
    this.#localNotice.value = pendingIsFiltered
      ? 'A waiting run is hidden by the current graph query.'
      : hiddenWaiting
        ? 'A waiting run is inside a collapsed item.'
        : 'No run is waiting for input.'
    this.invalidate()
  }
}

/**
 * The graph a person reads by default is the conversation's shape: branches, the turns on
 * each titled by what was asked, reviews, supervisors and workers, and where each branch
 * starts. Runs, execution environments, checkpoints and the relations between records are
 * bookkeeping: they open with a turn (Enter) or all at once with `d`.
 */
const SHAPE_TYPES: ReadonlySet<GraphNodeView['type']> = new Set([
  'conversation',
  'branch',
  'turn',
  'analysis',
  'supervisor',
  'worker',
])

export function graphDocument(
  view: BraidViewModel,
  notice?: string,
  collapsed: ReadonlySet<string> = new Set(),
  selectedId?: string,
  showDetails = false,
): EntityBrowserDocument {
  const details = new Map(
    (view.entityDetails ?? []).map((detail) => [detailKey(detail), detail] as const),
  )
  const hidden =
    view.hiddenGraphNodeCount === undefined
      ? undefined
      : `${view.hiddenGraphNodeCount} older nodes hidden`
  const combinedNotice = [notice, hidden].filter((value): value is string => value !== undefined)
  const selectedNode = view.graph.find((node) => `${node.type}:${node.id}` === selectedId)
  const selectedDetail = selectedId === undefined ? undefined : details.get(selectedId)
  const target =
    selectedNode === undefined
      ? executionTargetFor(view)
      : executionTargetForEntity(view, selectedNode.type, selectedNode.id)
  const visible = visibleGraphNodes(view.graph, collapsed)
  const graphQuery = view.graphQuery?.trim()
  const hints = [
    graphQuery ? `filter: ${graphQuery}` : undefined,
    'space collapse',
    'w waiting',
    showDetails ? 'd hide details' : 'd details',
  ].filter((value): value is string => value !== undefined)
  return {
    title: 'conversation graph',
    context:
      selectedDetail?.runtimeReadOnly === true
        ? 'Runtime observation · read-only'
        : `${target.profileName} · ${runnerDisplayName(target.runner)} · ${target.model}`,
    ...(combinedNotice.length === 0 ? {} : { notice: combinedNotice.join(' · ') }),
    filterHint: hints.join(' · '),
    emptyMessage: 'The first run creates the first graph node.',
    rows: showDetails
      ? detailRows(view, visible, details, collapsed)
      : shapeRows(view, visible, details, collapsed),
  }
}

/** Every record and relation, as the headless graph holds them. */
function detailRows(
  view: BraidViewModel,
  visible: readonly GraphNodeView[],
  details: ReadonlyMap<string, EntityDetailView>,
  collapsed: ReadonlySet<string>,
): EntityBrowserRow[] {
  const parentIds = new Set(view.graph.flatMap((node) => node.parentIds ?? []))
  return visible.map((node) => {
    const key = nodeKey(node)
    const edge = displayEdge(node)
    const elapsed = effectiveElapsedMs(node.status, node.startedAt, node.elapsedMs)
    const meta = [
      edge === undefined ? undefined : `─${edge}→`,
      elapsed === undefined ? undefined : formatDuration(elapsed),
    ]
      .filter((value): value is string => value !== undefined)
      .join(' · ')
    return {
      id: key,
      kind: node.type,
      title: `${foldMarker(key, parentIds.has(key), collapsed)}${displayTitle(node)}`,
      status: node.status,
      depth: node.depth,
      current: node.type === 'branch' && node.id === view.branch,
      ...(meta.length === 0 ? {} : { meta }),
      detailLines: nodeDetailLines(node, details, true),
    }
  })
}

/**
 * The conversation's shape. A turn row carries its runs: the agents that answered it by
 * product name, how long they took, and their status; the runs and their environments are
 * its details.
 */
function shapeRows(
  view: BraidViewModel,
  visible: readonly GraphNodeView[],
  details: ReadonlyMap<string, EntityDetailView>,
  collapsed: ReadonlySet<string>,
): EntityBrowserRow[] {
  const byKey = new Map(view.graph.map((node) => [nodeKey(node), node] as const))
  const shown = visible.filter((node) => SHAPE_TYPES.has(node.type))
  const shownParent = new Map<string, string | undefined>()
  const behind = new Map<string, GraphNodeView[]>()
  for (const node of view.graph) {
    const parent = shownAncestor(byKey, node)
    shownParent.set(nodeKey(node), parent)
    if (SHAPE_TYPES.has(node.type) || parent === undefined) continue
    const records = behind.get(parent) ?? []
    records.push(node)
    behind.set(parent, records)
  }
  const withChildren = new Set(
    view.graph
      .filter((node) => SHAPE_TYPES.has(node.type))
      .map((node) => shownParent.get(nodeKey(node)))
      .filter((key): key is string => key !== undefined),
  )
  return shown.map((node) => {
    const key = nodeKey(node)
    const runs = (behind.get(key) ?? []).filter((record) => record.type === 'run')
    const latestRun = runs.at(-1)
    const status = latestRun?.status ?? node.status
    const elapsed = runs.reduce<number | undefined>((total, run) => {
      const value = effectiveElapsedMs(run.status, run.startedAt, run.elapsedMs)
      return value === undefined ? total : (total ?? 0) + value
    }, undefined)
    const agents = [
      ...new Set(
        runs
          .map((run) => run.runner)
          .filter((runner): runner is string => runner !== undefined)
          .map((runner) => runnerDisplayName(sanitizeTerminalText(runner))),
      ),
    ]
    const meta = [
      node.type === 'branch' ? branchStart(node) : undefined,
      agents.length === 0 ? undefined : agents.join(', '),
      elapsed === undefined ? undefined : formatDuration(elapsed),
    ]
      .filter((value): value is string => value !== undefined)
      .join(' · ')
    let depth = 0
    for (
      let parent = shownParent.get(key);
      parent !== undefined && depth < 64;
      parent = shownParent.get(parent)
    )
      depth += 1
    return {
      id: key,
      kind: shapeKind(node),
      title: `${foldMarker(key, withChildren.has(key), collapsed)}${displayTitle(node)}`,
      status,
      quietStatus: status === 'complete' || status === 'completed',
      depth,
      current: node.type === 'branch' && node.id === view.branch,
      ...(meta.length === 0 ? {} : { meta }),
      detailLines: [
        ...nodeDetailLines(node, details, false),
        ...(behind.get(key) ?? []).flatMap((record) => [
          '',
          `── ${displayTitle(record)}`,
          ...nodeDetailLines(record, details, false),
        ]),
      ],
    }
  })
}

/** The row that shows a record by default: itself, or the turn or branch it belongs to. */
function shownRowId(graph: readonly GraphNodeView[], key: string): string {
  const byKey = new Map(graph.map((node) => [nodeKey(node), node] as const))
  const node = byKey.get(key)
  if (node === undefined || SHAPE_TYPES.has(node.type)) return key
  return shownAncestor(byKey, node) ?? key
}

function shownAncestor(
  byKey: ReadonlyMap<string, GraphNodeView>,
  node: GraphNodeView,
): string | undefined {
  let current = node
  for (let step = 0; step < 64; step += 1) {
    const parentKey = current.parentIds?.find((id) => {
      const parent = byKey.get(id)
      return parent !== undefined && parent.depth < current.depth
    })
    const parent = parentKey === undefined ? undefined : byKey.get(parentKey)
    if (parentKey === undefined || parent === undefined) return undefined
    if (SHAPE_TYPES.has(parent.type)) return parentKey
    current = parent
  }
  return undefined
}

function branchStart(node: GraphNodeView): string | undefined {
  const from = node.forkedFrom
  if (from === undefined) return undefined
  const branch = sanitizeTerminalText(from.branch)
  return from.turn === undefined
    ? `from ${branch}`
    : `from ${branch} after “${sanitizeTerminalText(from.turn)}”`
}

/** A turn and the conversation are named by their title; other rows say what they are. */
function shapeKind(node: GraphNodeView): string {
  if (node.type === 'turn' || node.type === 'conversation' || node.type === 'branch') return ''
  if (node.type === 'analysis') return 'review'
  return node.type
}

function foldMarker(key: string, hasChildren: boolean, collapsed: ReadonlySet<string>): string {
  return hasChildren ? (collapsed.has(key) ? '▸ ' : '▾ ') : ''
}

function nodeDetailLines(
  node: GraphNodeView,
  details: ReadonlyMap<string, EntityDetailView>,
  relations: boolean,
): string[] {
  const detail = details.get(nodeKey(node))
  const edge = relations ? displayEdge(node) : undefined
  const elapsed = effectiveElapsedMs(node.status, node.startedAt, node.elapsedMs)
  return [
    ...(elapsed === undefined ? [] : [`elapsed: ${formatDuration(elapsed)}`]),
    ...(detail?.lines ?? [
      `status: ${sanitizeTerminalText(node.status)}`,
      ...(node.runner === undefined
        ? []
        : [`agent: ${runnerDisplayName(sanitizeTerminalText(node.runner))}`]),
      ...(edge === undefined ? [] : [`relation: ${sanitizeTerminalText(edge)}`]),
    ]),
  ]
}

function nodeKey(node: GraphNodeView): string {
  return `${node.type}:${node.id}`
}

export function visibleGraphNodes(
  nodes: readonly GraphNodeView[],
  collapsed: ReadonlySet<string>,
): readonly GraphNodeView[] {
  if (collapsed.size === 0) return nodes
  const children = new Map<string, string[]>()
  for (const node of nodes) {
    const key = `${node.type}:${node.id}`
    for (const parentId of node.parentIds ?? []) {
      const values = children.get(parentId) ?? []
      values.push(key)
      children.set(parentId, values)
    }
  }
  const hidden = new Set<string>()
  const queue = [...collapsed]
  for (let cursor = 0; cursor < queue.length && cursor < 1024; cursor += 1) {
    const parentId = queue[cursor]
    if (parentId === undefined) continue
    for (const childId of children.get(parentId) ?? []) {
      if (hidden.has(childId)) continue
      hidden.add(childId)
      queue.push(childId)
    }
  }
  return nodes.filter((node) => !hidden.has(`${node.type}:${node.id}`))
}

function displayTitle(node: GraphNodeView): string {
  const title = sanitizeTerminalText(node.title)
  const repeated = `${node.type} ${node.id}`
  // The terminal projection names every node; an id is never a title.
  return title.toLocaleLowerCase() === repeated.toLocaleLowerCase() ? node.type : title
}

function displayEdge(node: GraphNodeView): string | undefined {
  if (!node.edgeLabel) return undefined
  const edge = sanitizeTerminalText(node.edgeLabel).replace(/[_-]+/gu, ' ').trim()
  if (edge === 'attached' && node.type === 'analysis') return 'attached analysis'
  return edge
}

function detailKey(detail: EntityDetailView): string {
  return `${detail.entityType}:${detail.entityId}`
}

function emptyGraphDocument(): EntityBrowserDocument {
  return {
    title: 'conversation graph',
    emptyMessage: 'The first run creates the first graph node.',
    rows: [],
  }
}
