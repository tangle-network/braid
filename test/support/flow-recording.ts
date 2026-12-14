import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { RecordingTerminal } from './recording-terminal.js'

/**
 * A terminal for a flow test that also keeps the flow as evidence: when `root` names a
 * directory, each `frame` writes the screen as text and `finish` writes the asciicast of the
 * whole session. Without a root it only drives the test.
 */
export class FlowRecording {
  readonly terminal: RecordingTerminal
  readonly #root: string | undefined
  readonly #flow: string
  #frames = 0

  constructor(flow: string, root: string | undefined, columns: number, rows: number) {
    this.terminal = new RecordingTerminal(columns, rows)
    this.#root = root === undefined || root.length === 0 ? undefined : root
    this.#flow = flow
  }

  /** Keep the screen as it is now, numbered in the order the flow reached it. */
  async frame(name: string): Promise<void> {
    if (this.#root === undefined) return
    await this.terminal.waitForRender()
    this.#frames += 1
    const number = String(this.#frames).padStart(2, '0')
    await mkdir(this.#root, { recursive: true })
    await writeFile(
      join(this.#root, `${this.#flow}-${number}-${name}.txt`),
      `${this.terminal
        .getViewport()
        .map((line) => line.trimEnd())
        .join('\n')}\n`,
    )
  }

  async finish(title: string): Promise<void> {
    if (this.#root === undefined) return
    await mkdir(this.#root, { recursive: true })
    await writeFile(join(this.#root, `${this.#flow}.cast`), this.terminal.cast(title))
  }
}
