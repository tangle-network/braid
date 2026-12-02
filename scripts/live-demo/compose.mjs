// Renders the retimed casts into the README media: a window with a title strip
// that carries the real-time clock, on a transparent canvas, in a dark-page and a
// light-page variant. Uses only agg and core ffmpeg filters and encoders.
// Usage: node scripts/live-demo/compose.mjs <hero dir> [--assets <dir>]
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { writeCastGif } from '../capture-visual-support.mjs'
import { aggTheme, loadBrandPalette } from './palette.mjs'

const run = promisify(execFile)
const repository = fileURLToPath(new URL('../../', import.meta.url))
const FONT_DIR = join(repository, 'artifacts', 'demo', 'fonts')
// Geist Mono (SIL OFL 1.1) from github.com/vercel/geist-font, release v1.9.2.
const GEIST_RELEASE = {
  url: 'https://github.com/vercel/geist-font/releases/download/v1.9.2/geist-font-v1.9.2.zip',
  sha256: '15f066d58dcb99fb10014a49913009fdaf41e464cfb8851a44b44e593c95d3d8',
  files: {
    'GeistMono-Regular.ttf': '686914333e77a620c85b35481064788deb33fc25f69901bdbf296c1bbc26a7fe',
    'GeistMono-Bold.ttf': '8e4dd6ba6c0d420537f400c64cdc130969ab7a4425bb799aa3e07b961dd3062f',
    'GeistMono-Italic.ttf': '19a65f0ecfb6ca4254ca34266a0663bd97d7005badedb9b02617ed0ea6a3734a',
    'GeistMono-BoldItalic.ttf': '54c0663ee889d3a7b925f58cac889e5bd17009fd7e22b8e6902254668ab0e47c',
  },
}
const FONT_FAMILY_GEIST = 'Geist Mono,DejaVu Sans Mono'
const FONT_FAMILY_FALLBACK = 'DejaVu Sans Mono'
const PAD = 28
const BAR = 44
const RADIUS = 12
const MARGIN = 40
// GitHub's own page colours, used only to flatten the GIF, MP4 and still.
const GITHUB_LIGHT_PAGE = 'white'
const GITHUB_DARK_PAGE = '0x0d1117'
// Our own size targets (recording spec section 8), in bytes.
const BUDGET = {
  heroPng: 4_000_000,
  heroGif: 5_000_000,
  mp4: 3_000_000,
  webm: 3_000_000,
  clipPng: 1_500_000,
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

async function ffmpeg(args) {
  await run('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 16 * 1024 * 1024 })
}

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** Fetches the pinned Geist Mono files once; falls back to DejaVu Sans Mono alone. */
export async function ensureFonts() {
  const present = await Promise.all(
    Object.entries(GEIST_RELEASE.files).map(async ([name, expected]) => {
      const path = join(FONT_DIR, name)
      return (await exists(path)) && sha256(await readFile(path)) === expected
    }),
  )
  if (present.every(Boolean))
    return { family: FONT_FAMILY_GEIST, fontDir: FONT_DIR, font: 'Geist Mono' }
  try {
    const response = await fetch(GEIST_RELEASE.url, { signal: AbortSignal.timeout(60_000) })
    assert.ok(response.ok, `font download returned HTTP ${response.status}`)
    const archive = Buffer.from(await response.arrayBuffer())
    assert.equal(sha256(archive), GEIST_RELEASE.sha256, 'The Geist release archive changed')
    await mkdir(FONT_DIR, { recursive: true })
    const archivePath = join(FONT_DIR, 'geist-font.zip')
    await writeFile(archivePath, archive)
    await run('unzip', [
      '-o',
      '-j',
      '-q',
      archivePath,
      ...Object.keys(GEIST_RELEASE.files).map((name) => `geist-font/GeistMono/ttf/${name}`),
      '-d',
      FONT_DIR,
    ])
    await rm(archivePath, { force: true })
    for (const [name, expected] of Object.entries(GEIST_RELEASE.files))
      assert.equal(sha256(await readFile(join(FONT_DIR, name))), expected, `${name} changed`)
    return { family: FONT_FAMILY_GEIST, fontDir: FONT_DIR, font: 'Geist Mono' }
  } catch (error) {
    process.stderr.write(
      `Geist Mono unavailable (${error.message}); rendering with DejaVu Sans Mono\n`,
    )
    return { family: FONT_FAMILY_FALLBACK, fontDir: undefined, font: 'DejaVu Sans Mono' }
  }
}

async function videoSize(path) {
  const { stdout } = await run('ffprobe', [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_entries',
    'stream=width,height',
    '-of',
    'csv=p=0',
    path,
  ])
  const [width, height] = stdout.trim().split(',').map(Number)
  return { width, height }
}

const even = (value) => value + (value % 2)

async function roundedMask(width, height, radius, path) {
  const r = radius
  await ffmpeg([
    '-f',
    'lavfi',
    '-i',
    `color=black:s=${width}x${height}:d=1,format=gray,geq=lum='255*if(gt(abs(X+0.5-W/2),W/2-${r})*gt(abs(Y+0.5-H/2),H/2-${r}),clip(${r}+0.5-hypot(abs(X+0.5-W/2)-(W/2-${r}),abs(Y+0.5-H/2)-(H/2-${r})),0,1),1)'`,
    '-frames:v',
    '1',
    path,
  ])
}

/** Renders one retimed cast pair into dark and light window masters. */
async function renderWindow(cast, strip, duration, work, palette, fonts) {
  await mkdir(work, { recursive: true })
  const termGif = join(work, 'term.gif')
  const stripGif = join(work, 'strip.gif')
  const common = {
    fontDir: fonts.fontDir,
    fontFamily: fonts.family,
    fontSize: 26,
    fpsCap: 30,
    speed: 1,
    idleTimeLimit: 600,
    lastFrameDuration: 0.1,
  }
  await writeCastGif(cast, termGif, { ...common, theme: aggTheme(palette), lineHeight: 1.25 })
  await writeCastGif(strip, stripGif, {
    ...common,
    theme: aggTheme(palette, { strip: true }),
    lineHeight: 1.6,
  })
  const { width: tw, height: th } = await videoSize(termGif)
  const ww = even(tw + 2 * PAD)
  const wh = even(th + 2 * PAD + BAR)
  const cw = even(ww + 2 * MARGIN)
  const ch = even(wh + 2 * MARGIN)
  const mask = join(work, 'mask.png')
  const ringMask = join(work, 'ring-mask.png')
  await roundedMask(ww, wh, RADIUS, mask)
  await roundedMask(ww + 2, wh + 2, RADIUS + 1, ringMask)
  const frames = { dark: join(work, 'frame-dark.png'), light: join(work, 'frame-light.png') }
  await ffmpeg([
    '-f',
    'lavfi',
    '-i',
    `color=black@0:s=${cw}x${ch}:d=1,format=rgba`,
    '-i',
    ringMask,
    '-filter_complex',
    `color=0x${palette.hairline}:s=${ww + 2}x${wh + 2}:d=1,format=rgba[c];[1:v]format=gray[m];[c][m]alphamerge[r];[0:v][r]overlay=${MARGIN - 1}:${MARGIN - 1}:format=auto`,
    '-frames:v',
    '1',
    frames.dark,
  ])
  await ffmpeg([
    '-f',
    'lavfi',
    '-i',
    `color=black@0:s=${cw}x${ch}:d=1,format=rgba`,
    '-i',
    mask,
    '-filter_complex',
    `color=black:s=${ww}x${wh}:d=1,format=rgba[c];[1:v]format=gray,lutyuv=y='val*0.22'[m];[c][m]alphamerge[s];[0:v][s]overlay=${MARGIN}:${MARGIN + 12}:format=auto,gblur=sigma=16:planes=15`,
    '-frames:v',
    '1',
    frames.light,
  ])
  // agg writes no frame for an event that changes nothing on screen, so each GIF ends
  // at its last visible change. Hold the last frame until the retimed cast ends.
  const hold = `tpad=stop_mode=clone:stop=-1,trim=duration=${duration}`
  const masters = {}
  for (const variant of ['dark', 'light']) {
    masters[variant] = join(work, `master-${variant}.mov`)
    await ffmpeg([
      '-i',
      frames[variant],
      '-i',
      stripGif,
      '-i',
      termGif,
      '-i',
      mask,
      '-filter_complex',
      `[1:v]fps=30,${hold},crop=iw:min(ih\\,${BAR}),pad=${ww}:${BAR}:${PAD}:(${BAR}-ih)/2:color=0x${palette.card},format=rgba[s];[2:v]fps=30,${hold},pad=${ww}:${wh - BAR}:${PAD}:${PAD}:color=0x${palette.canvas},format=rgba[t];[s][t]vstack=inputs=2[w];[3:v]format=gray[m];[w][m]alphamerge[wr];[0:v]loop=loop=-1:size=1:start=0,format=rgba[f];[f][wr]overlay=${MARGIN}:${MARGIN}:shortest=1:format=auto,format=rgba`,
      '-c:v',
      'png',
      '-pix_fmt',
      'rgba',
      masters[variant],
    ])
  }
  return { masters, canvas: { width: cw, height: ch }, terminal: { width: tw, height: th } }
}

// A paused, reduced-motion or still preview of an animated image shows its first frame
// (GitHub's paused view and Chrome's and Safari's canvas previews draw frame 0; a separate
// APNG default image reaches only decoders that ignore the animation). So frame 0 is the
// clip's strongest frame, held briefly, and the animation follows from the start.
const POSTER_HOLD_SECONDS = 1.5

/** The moment each clip is shown at its strongest, in retimed seconds. */
export function posterTime(name, entry) {
  if (name === 'hero') {
    // The review with its findings and the sent one marked, just before it closes.
    const end = entry.markers['hero:end']
    if (end === undefined) throw new Error('The hero has no hero:end marker for its poster')
    return Math.max(0, end - 0.3)
  }
  // The fork ends on /graph and the switch on the new agent's reply: the last frame.
  return Math.max(0, entry.duration - 0.2)
}

async function withPoster(master, posterAt, path) {
  await ffmpeg([
    '-i',
    master,
    '-filter_complex',
    `[0:v]split[a][b];[a]trim=start=${posterAt}:duration=0.034,setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${POSTER_HOLD_SECONDS}[p];[b]setpts=PTS-STARTPTS[m];[p][m]concat=n=2:v=1,format=rgba`,
    '-c:v',
    'png',
    '-pix_fmt',
    'rgba',
    path,
  ])
}

async function animatedPng(master, path) {
  await ffmpeg([
    '-i',
    master,
    '-vf',
    'mpdecimate=hi=1:lo=1:frac=0:max=15',
    '-fps_mode',
    'vfr',
    '-c:v',
    'apng',
    '-plays',
    '0',
    '-f',
    'apng',
    path,
  ])
}

async function sizeOf(path) {
  return (await stat(path)).size
}

export async function compose(heroDirectory, { assets }) {
  const root = resolve(heroDirectory)
  const timeline = JSON.parse(await readFile(join(root, 'timeline.json'), 'utf8'))
  const guard = JSON.parse(await readFile(join(root, 'guard.json'), 'utf8'))
  if (guard.status === 'failed')
    throw new Error('The frame guard failed; compose refuses to render')
  const palette = await loadBrandPalette()
  const fonts = await ensureFonts()
  await mkdir(assets, { recursive: true })
  const work = join(tmpdir(), `braid-compose-${process.pid}`)
  const outputs = {}
  const budgetProblems = []
  const check = (path, budget, size) => {
    if (size > budget) budgetProblems.push(`${path} is ${size} bytes; budget ${budget}`)
  }
  try {
    for (const [name, entry] of Object.entries(timeline)) {
      const rendered = await renderWindow(
        entry.cast,
        entry.strip,
        entry.duration,
        join(work, name),
        palette,
        fonts,
      )
      const stem = name === 'hero' ? 'braid-hero' : `braid-${name}`
      const posterAt = posterTime(name, entry)
      const postered = {}
      for (const variant of ['dark', 'light']) {
        postered[variant] = join(work, name, `postered-${variant}.mov`)
        await withPoster(rendered.masters[variant], posterAt, postered[variant])
      }
      outputs[`${stem}-poster`] = { at: posterAt, holdSeconds: POSTER_HOLD_SECONDS }
      for (const variant of ['dark', 'light']) {
        const path = join(assets, `${stem}-${variant}.png`)
        await animatedPng(postered[variant], path)
        const size = await sizeOf(path)
        check(path, name === 'hero' ? BUDGET.heroPng : BUDGET.clipPng, size)
        outputs[`${stem}-${variant}.png`] = { path, size }
      }
      if (name !== 'hero') continue
      const { width: cw, height: ch } = rendered.canvas
      const gif = join(assets, 'braid-hero.gif')
      await ffmpeg([
        '-i',
        postered.light,
        '-filter_complex',
        `color=${GITHUB_LIGHT_PAGE}:s=${cw}x${ch}[bg];[bg][0:v]overlay=shortest=1:format=auto,fps=15,mpdecimate=hi=1:lo=1:frac=0:max=8,split[a][b];[a]palettegen=stats_mode=diff:max_colors=128[p];[b][p]paletteuse=dither=none:diff_mode=rectangle`,
        '-fps_mode',
        'vfr',
        '-loop',
        '0',
        gif,
      ])
      const mp4 = join(root, 'braid-hero.mp4')
      await ffmpeg([
        '-i',
        rendered.masters.dark,
        '-filter_complex',
        `color=${GITHUB_DARK_PAGE}:s=${cw}x${ch}[bg];[bg][0:v]overlay=shortest=1:format=auto,format=yuv420p`,
        '-r',
        '30',
        '-c:v',
        'libx264',
        '-crf',
        '18',
        '-preset',
        'slow',
        '-tune',
        'animation',
        '-movflags',
        '+faststart',
        mp4,
      ])
      const webm = join(root, 'braid-hero.webm')
      await ffmpeg([
        '-i',
        rendered.masters.dark,
        '-vf',
        'format=yuva420p',
        '-c:v',
        'libvpx-vp9',
        '-crf',
        '30',
        '-b:v',
        '0',
        '-auto-alt-ref',
        '0',
        webm,
      ])
      const still = join(assets, 'braid-review.png')
      const reviewAt = entry.markers['still:review']
      if (reviewAt === undefined) throw new Error('The hero has no still:review marker')
      const stillAt = reviewAt + 1.5
      // Take the frame first, then flatten it: overlaying the seeked master directly onto
      // a colour source emits the bare background before the master's frame arrives.
      const frame = join(work, 'review-frame.png')
      await ffmpeg(['-ss', String(stillAt), '-i', rendered.masters.dark, '-frames:v', '1', frame])
      await ffmpeg([
        '-i',
        frame,
        '-filter_complex',
        `color=${GITHUB_DARK_PAGE}:s=${cw}x${ch}[bg];[bg][0:v]overlay=format=auto:shortest=1`,
        '-frames:v',
        '1',
        still,
      ])
      for (const [label, path, budget] of [
        ['braid-hero.gif', gif, BUDGET.heroGif],
        ['braid-hero.mp4', mp4, BUDGET.mp4],
        ['braid-hero.webm', webm, BUDGET.webm],
        ['braid-review.png', still, Number.POSITIVE_INFINITY],
      ]) {
        const size = await sizeOf(path)
        check(path, budget, size)
        outputs[label] = { path, size }
      }
      outputs.canvas = rendered.canvas
    }
  } finally {
    await rm(work, { force: true, recursive: true })
  }
  const report = {
    font: fonts.font,
    outputs: Object.fromEntries(
      await Promise.all(
        Object.entries(outputs).map(async ([label, value]) =>
          value.path === undefined
            ? [label, value]
            : [label, { ...value, sha256: sha256(await readFile(value.path)) }],
        ),
      ),
    ),
    budgetProblems,
  }
  await writeFile(join(root, 'compose.json'), `${JSON.stringify(report, null, 2)}\n`)
  if (budgetProblems.length > 0) throw new Error(`Media over budget:\n${budgetProblems.join('\n')}`)
  return report
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const heroDirectory = args.find(
    (arg, index) => !arg.startsWith('--') && args[index - 1] !== '--assets',
  )
  if (heroDirectory === undefined) throw new Error('usage: compose.mjs <hero dir> [--assets <dir>]')
  const assetsIndex = args.indexOf('--assets')
  const assets = resolve(
    assetsIndex < 0 ? join(repository, 'docs', 'assets') : args[assetsIndex + 1],
  )
  process.stdout.write(`${JSON.stringify(await compose(heroDirectory, { assets }), null, 2)}\n`)
}
