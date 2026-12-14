// The capability matrix: 17 capabilities x 4 runners x 2 places x 2 routes = 272 cells.
// A cell id is `<capability>/<runner>/<place>/<route>`. Every cell is green or red; none is skipped.

export const RUNNERS = Object.freeze(['claude-code', 'codex', 'pi', 'opencode'])
export const PLACES = Object.freeze(['bridge', 'sandbox'])
export const ROUTES = Object.freeze(['structured', 'terminal'])

export const RED_REASONS = Object.freeze([
  // The probe ran and its assertion did not hold.
  'assertion-failed',
  // The instrument has no way to exercise the capability on this route yet; `failure.message` names what is missing.
  'not-drivable',
  // The runner or place was not reachable in this run (not signed in, no Sandbox credential, no Bridge).
  'unavailable',
  // The runner's own terminal has no such capability, so there is nothing for Braid to carry.
  'not-native',
  // The probe itself broke before it could judge the capability.
  'error',
])

function capability(row, slug, title, assertion, owners) {
  return Object.freeze({
    id: `${String(row).padStart(2, '0')}-${slug}`,
    row,
    title,
    assertion,
    owners: Object.freeze(owners),
  })
}

// `owners` names the lane that acts first for each layer on the local structured route (design note lane map).
export const CAPABILITIES = Object.freeze([
  capability(
    1,
    'steer',
    'Mid-turn steering',
    'a steer sent while a turn runs is accepted and a marker that exists only in the steer text appears in that same run',
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    2,
    'queue',
    'Queue input for the next turn',
    'text queued while a turn runs starts a second run after the first ends, and that run carries the queued marker',
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    3,
    'subagents',
    'Subagents and the task tool',
    'a user-level subagent whose file holds a marker is invoked, the marker reaches the output, and Braid shows the child task',
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    4,
    'skills',
    'Skills',
    'a user-level skill whose file holds a marker is used and the marker reaches the output',
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    5,
    'hooks',
    'Hooks',
    'a user-level hook writes a marker file that names this run during the turn',
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    6,
    'mcp',
    'MCP servers',
    "a user-level MCP server's tool is called: the server writes a marker file and its return value reaches the output",
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    7,
    'slash-commands',
    "The runner's slash commands",
    "Braid lists the runner's advertised commands and a user-level command sent as a turn runs as a command (its marker appears)",
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    8,
    'plan-mode',
    'Plan mode',
    'a turn in plan mode produces a plan interaction in Braid and writes no file before it is answered',
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    9,
    'permissions',
    'Permission prompts',
    "a tool call produces a permission interaction in Braid; after it is declined the tool's marker file does not exist",
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    10,
    'attachments',
    'Image and file attachments',
    'an image attached to the turn is described: the output names the word drawn in the image',
    { bridge: 'bp-provider', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    11,
    'native-resume',
    'Resume an existing native session',
    'a session the runner started outside Braid, holding a marker, is resumed through Braid and the next turn recalls the marker',
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    12,
    'background-shell',
    'Background shells across turns',
    'a background shell started in turn 1 still writes its heartbeat during and after turn 2',
    { bridge: 'bp-provider', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    13,
    'memory',
    'Memory files',
    'a user-level memory file holds a marker and the turn output carries it',
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    14,
    'cost',
    'Cost and tokens',
    'the finished run reports token usage above zero and a cost above zero with a status label',
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    15,
    'cancel',
    'Cancellation',
    "cancel_run ends the run as cancelled and the runner's tool process for that run stops",
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    16,
    'switch',
    'Model, effort and runner switch',
    "a model override takes effect: the next run's record names the new model and still answers",
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
  capability(
    17,
    'compaction',
    'Long-context compaction',
    'a session pushed past the chosen context marker compacts, stays alive, and the next turn recalls a marker from turn 1',
    { bridge: 'bp-bridge-parity', provider: 'bp-provider', braid: 'bp-braid-structured' },
  ),
])

const capabilityById = new Map(CAPABILITIES.map((entry) => [entry.id, entry]))

export function cellId(capabilityId, runner, place, route) {
  return `${capabilityId}/${runner}/${place}/${route}`
}

/** The lane that acts first on a red cell, by the layer the probe found lacking. */
export function ownerFor(cell, layer = 'bridge') {
  if (layer === 'instrument') return 'bp-matrix'
  if (layer === 'runner') return 'lead'
  if (cell.route === 'terminal') {
    // Braid's terminal client and the provider package sit in front of both places.
    if (layer === 'provider') return 'bp-provider'
    if (layer === 'braid') return 'bp-braid-terminal'
    return cell.place === 'sandbox' ? 'bp-sandbox-terminal' : 'bp-bridge-pty'
  }
  if (cell.place === 'sandbox') {
    // No lane owns the Sandbox structured route; the sidecar belongs to bp-sandbox-terminal, the provider
    // package (model ids) to bp-provider, the rest to the lead.
    if (layer === 'braid') return 'bp-braid-structured'
    if (layer === 'provider') return 'bp-provider'
    return layer === 'sandbox' ? 'bp-sandbox-terminal' : 'lead'
  }
  return capabilityById.get(cell.capability).owners[layer] ?? 'lead'
}

export const CELLS = Object.freeze(
  CAPABILITIES.flatMap((entry) =>
    RUNNERS.flatMap((runner) =>
      PLACES.flatMap((place) =>
        ROUTES.map((route) =>
          Object.freeze({
            id: cellId(entry.id, runner, place, route),
            capability: entry.id,
            row: entry.row,
            runner,
            place,
            route,
            assertion: entry.assertion,
          }),
        ),
      ),
    ),
  ),
)

function segmentMatches(pattern, value) {
  return pattern === '*' || pattern === value
}

/** Expand selectors (`<capability>/<runner>/<place>/<route>`, any segment may be `*`) into cells. */
export function selectCells(selectors) {
  if (selectors === undefined || selectors.length === 0) return [...CELLS]
  const selected = new Map()
  for (const selector of selectors) {
    const segments = selector.split('/')
    if (segments.length !== 4 || segments.some((segment) => segment.length === 0))
      throw new Error(
        `cell selector ${JSON.stringify(selector)} is not <capability>/<runner>/<place>/<route>`,
      )
    const matches = CELLS.filter(
      (cell) =>
        segmentMatches(segments[0], cell.capability) &&
        segmentMatches(segments[1], cell.runner) &&
        segmentMatches(segments[2], cell.place) &&
        segmentMatches(segments[3], cell.route),
    )
    if (matches.length === 0)
      throw new Error(`cell selector ${JSON.stringify(selector)} matches no cell`)
    for (const cell of matches) selected.set(cell.id, cell)
  }
  return CELLS.filter((cell) => selected.has(cell.id))
}

export function capabilityOf(cell) {
  return capabilityById.get(cell.capability)
}
