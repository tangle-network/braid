import { readFile } from 'node:fs/promises'

// Every brand colour in the recordings comes from the generated brand palette
// (palettes.dark of @tangle-network/brand), never from a literal in these scripts.
const GENERATED = new URL('./brand-palette.generated.json', import.meta.url)
const ROLES = [
  'canvas',
  'card',
  'well',
  'hairline',
  'ink',
  'inkSecondary',
  'inkMuted',
  'accentText',
  'brandPurple',
  'successText',
  'warningText',
  'dangerText',
  'infoText',
]
// agg's bright white is not a brand role; the recording spec fixes it.
const BRIGHT_WHITE = 'ffffff'

export async function loadBrandPalette(path = process.env.BRAID_DEMO_PALETTE) {
  const source = path ?? GENERATED
  let parsed
  try {
    parsed = JSON.parse(await readFile(source, 'utf8'))
  } catch (error) {
    throw new Error(
      `The demo needs the generated brand palette at ${String(source)} (pnpm check:brand-palette writes it): ${error.message}`,
    )
  }
  // The generator writes { source, palette }; a brand file has palettes.dark.
  const palette = parsed.palette ?? parsed.dark ?? parsed.palettes?.dark ?? parsed
  const missing = ROLES.filter((role) => !/^#[0-9a-f]{6}$/iu.test(palette[role] ?? ''))
  if (missing.length > 0)
    throw new Error(`The brand palette at ${String(source)} lacks ${missing.join(', ')}`)
  return Object.freeze(
    Object.fromEntries(ROLES.map((role) => [role, palette[role].slice(1).toLowerCase()])),
  )
}

/** agg --theme: background, foreground, then ANSI 0-15, per recording spec section 3b. */
export function aggTheme(palette, { strip = false } = {}) {
  const p = palette
  return [
    strip ? p.card : p.canvas,
    strip ? p.inkMuted : p.ink,
    p.well,
    p.dangerText,
    p.successText,
    p.warningText,
    p.infoText,
    p.accentText,
    p.infoText,
    p.inkSecondary,
    p.inkMuted,
    p.dangerText,
    p.successText,
    p.warningText,
    p.infoText,
    p.brandPurple,
    p.infoText,
    BRIGHT_WHITE,
  ].join(',')
}

export function truecolor(hex) {
  const value = Number.parseInt(hex, 16)
  return `\u001b[38;2;${(value >> 16) & 255};${(value >> 8) & 255};${value & 255}m`
}
