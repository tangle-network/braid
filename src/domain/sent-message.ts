import type { BraidMessagePart } from './state.js'

/**
 * A message the person sent into a run that was already open. It sits among the run's own parts at
 * the point where the runner took it, so the answer that follows reads as the answer to it.
 */
export function sentMessagePart(id: string, text: string, toolName?: string): BraidMessagePart {
  return {
    id,
    kind: 'system',
    status: 'complete',
    text,
    metadata: {
      sentByUser: true,
      ...(toolName === undefined ? {} : { whileInBackground: toolName }),
    },
  }
}

export function isSentMessagePart(
  part: Pick<BraidMessagePart, 'metadata'> & { readonly kind: string },
): boolean {
  return part.kind === 'system' && part.metadata?.sentByUser === true
}
