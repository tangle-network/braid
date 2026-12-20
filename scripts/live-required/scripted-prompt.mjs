// The built-in Router stream returns a single real tool call, then the tool's actual output.
// A missing call, failed mutation, interrupted stream or wrong result fails the consuming proof.
export function scriptedShell(command, runner = 'opencode', description = 'Run one command') {
  const input = runner === 'pi' ? { command } : { command, description, timeout: 240_000 }
  return `Call the tool bash with exactly ${JSON.stringify(input)}`
}
