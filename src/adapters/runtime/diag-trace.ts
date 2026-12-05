import { appendFileSync } from 'node:fs'
// Diagnostic only (diag/retained-trace): step names and error messages, never prompts or keys.
export function diagTrace(step: string, detail?: unknown): void {
  const file = process.env.BRAID_RETAINED_DEBUG_FILE
  if (!file) return
  const text =
    detail instanceof Error ? `${detail.name}: ${detail.message}` : detail === undefined ? '' : String(detail)
  try {
    appendFileSync(file, `${new Date().toISOString()} ${process.pid} ${step} ${text.slice(0, 1500)}\n`)
  } catch {}
}
