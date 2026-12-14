const PASTE_START = '\u001b[200~'
const PASTE_END = '\u001b[201~'
const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp)$/iu

/**
 * Dropping a file on the terminal pastes its path. A pasted image path becomes the `@path`
 * reference the composer attaches on send; every other paste is left to the editor.
 */
export function pastedImageReference(data: string): string | undefined {
  if (!data.startsWith(PASTE_START) || !data.endsWith(PASTE_END)) return undefined
  const content = data.slice(PASTE_START.length, -PASTE_END.length).trim()
  if (content.length === 0 || /[\r\n]/u.test(content)) return undefined
  // Terminals quote a dropped path or escape its spaces.
  const quoted = /^'([^']*)'$/u.exec(content) ?? /^"([^"]*)"$/u.exec(content)
  const path = quoted?.[1] ?? content.replace(/\\(.)/gu, '$1')
  if (!(path.startsWith('/') || path.startsWith('~/')) || !IMAGE_PATH.test(path)) return undefined
  if (path.includes('"')) return undefined
  return /\s/u.test(path) ? `@"${path}" ` : `@${path} `
}
