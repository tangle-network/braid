import type { InputPart } from '@tangle-network/agent-interface'
import { type TurnAttachment, turnInputParts } from '../../domain/turn-input.js'

/**
 * What a provider turn carries. A text-only turn stays a prompt. A turn with files or images goes
 * as canonical input parts with the text first, because a provider that receives parts reads only
 * the parts.
 */
export function providerTurnContent(
  text: string,
  attachments: readonly TurnAttachment[] | undefined,
): { readonly prompt: string } | { readonly parts: InputPart[] } {
  if (attachments === undefined || attachments.length === 0) return { prompt: text }
  return { parts: [...turnInputParts(text, attachments)] }
}
