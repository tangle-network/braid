import { NativeContextBoundaryProofSchema } from '@tangle-network/agent-interface'
import { harnessDisplayName } from '@tangle-network/agent-interface/harness'
import { providerCause } from '../../domain/provider-values.js'
import { NativeContinuationRefusedError, RunStartRefusedError } from '../../ports/execution.js'

/** The provider carries the Bridge's HTTP response in the rejected-request error's message. */
export function bridgeStartFailure(error: unknown, runner: string): unknown {
  let current = error
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    const status: unknown = Reflect.get(current, 'status')
    const message: unknown = Reflect.get(current, 'message')
    const prefix = typeof status === 'number' ? `cli-bridge ${status}: ` : undefined
    if (
      typeof status === 'number' &&
      typeof message === 'string' &&
      prefix &&
      message.startsWith(prefix)
    ) {
      const detail = message.slice(prefix.length)
      const body = bridgeErrorBody(detail)
      if (status === 404 && body?.type === 'unknown_session') {
        return new NativeContinuationRefusedError({
          status: 'unknown_session',
          ...(typeof body.message === 'string' ? { providerMessage: body.message } : {}),
        })
      }
      if (status === 409 && body?.type === 'context_boundary_mismatch') {
        const expected = NativeContextBoundaryProofSchema.safeParse(body.expected_boundary)
        const actual = NativeContextBoundaryProofSchema.safeParse(body.actual_boundary)
        return new NativeContinuationRefusedError({
          status: 'boundary_mismatch',
          ...(typeof body.message === 'string' ? { providerMessage: body.message } : {}),
          ...(expected.success ? { expectedBoundary: expected.data } : {}),
          ...(actual.success ? { actualBoundary: actual.data } : {}),
        })
      }
      if (!body && !detail.trimStart().startsWith('{')) return error
      const reason = sessionRefusalMessage(harnessDisplayName(runner), body, status)
      // A server error may follow dispatch. Keep reconciliation unless the Bridge refused the
      // request at admission or explicitly confirmed it never dispatched the turn.
      const refused =
        body?.provider_dispatch === 'not_started' ||
        (body?.type === 'capability_denied' && [400, 403, 501].includes(status))
      const failure = refused ? new RunStartRefusedError(reason) : new Error(reason)
      failure.name = 'CliBridgeRequestRejectedError'
      return failure
    }
    current = Reflect.get(current, 'cause')
  }
  return error
}

function sessionRefusalMessage(
  runner: string,
  body: Record<string, unknown> | undefined,
  status: number,
): string {
  const reason = providerCause(body?.message)
  if (body?.type === 'capability_denied' && reason) {
    if (
      reason.startsWith('continuing a session the runner started needs host_configuration "user"')
    )
      return `${runner} cannot resume this session on an isolated Bridge, so choose a connection that uses the runner's own configuration.`
    const field = /cannot enforce (?:the requested )?agent_profile[. ](permissions|tools)\b/u.exec(
      reason,
    )?.[1]
    if (field) {
      const rules =
        field === 'permissions'
          ? "the profile's permission rules"
          : "the profile's tool restrictions"
      return `${runner} cannot enforce ${rules}, so choose a runner that supports them.`
    }
  }
  if (body?.type === 'executor_saturated')
    return 'All Bridge execution slots are occupied. Close an idle session or wait for an active session to finish, then retry.'
  const fix = providerCause(body?.fix)
  const next =
    fix?.replace(/[.!]+$/u, '') ??
    (body?.type === 'capability_denied'
      ? 'choose a runner or connection that supports this request'
      : 'check the connection and session settings')
  if (!reason) return `CLI Bridge could not start ${runner} (HTTP ${status}), so ${next}.`
  return `CLI Bridge could not start ${runner} (${reason.replace(/[.!]+$/u, '')}), so ${next}.`
}

function bridgeErrorBody(text: string): Record<string, unknown> | undefined {
  try {
    const body: unknown = JSON.parse(text)
    const failure: unknown = body && typeof body === 'object' && Reflect.get(body, 'error')
    if (typeof failure === 'object' && failure !== null && !Array.isArray(failure))
      return failure as Record<string, unknown>
  } catch {
    // A reverse proxy may answer with a different body.
  }
  return undefined
}
