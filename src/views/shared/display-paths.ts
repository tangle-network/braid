/** The environment a terminal reads the person's home directory from. */
export interface HomeEnvironment {
  readonly HOME?: string | undefined
  readonly USERPROFILE?: string | undefined
}

/**
 * Tool output as a person reads it on screen: a path inside the workspace is shown relative
 * to it (`src/slugify.js`, or `.` for the workspace itself), and a path under the home
 * directory starts with `~`. "EISDIR: … read '/tmp/take/slugify/src'" reads "… read 'src'".
 * Only the terminal projection rewrites text; stored records and exports keep the real paths.
 */
export function displayPathText(
  text: string,
  workspace: string | null | undefined,
  environment: HomeEnvironment = process.env,
): string {
  let shown = text
  const root = directory(workspace)
  if (root !== undefined) shown = replaceDirectory(shown, root, '', '.')
  const home = directory(environment.HOME ?? environment.USERPROFILE)
  if (home !== undefined && (root === undefined || !home.startsWith(`${root}/`)))
    shown = replaceDirectory(shown, home, '~/', '~')
  return shown
}

function directory(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim().replace(/[\\/]+$/u, '')
  // The filesystem root is a prefix of every path; rewriting it would hide them all.
  return trimmed === undefined || trimmed.length < 2 ? undefined : trimmed
}

/**
 * Rewrites `<root>/rest` to `<childPrefix>rest` and a bare `<root>` to `self`. The root must
 * end at a path boundary, so `/work` never rewrites `/workspace`.
 */
function replaceDirectory(text: string, root: string, childPrefix: string, self: string): string {
  const pattern = new RegExp(`${escapeRegExp(root)}(?:([\\\\/])|(?![\\w.-]))`, 'gu')
  return text.replace(pattern, (_match, separator: string | undefined) =>
    separator === undefined ? self : childPrefix,
  )
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}
