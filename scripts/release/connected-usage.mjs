// Replay, catalog and scripted release checks have no reason to use a signed-in client.
export function refuseConnectedCI(environment = process.env) {
  if (
    ['CI', 'GITHUB_ACTIONS', 'GITHUB_RUN_ID', 'BUILDKITE', 'JENKINS_URL', 'GITLAB_CI'].some(
      (name) => Object.hasOwn(environment, name),
    )
  )
    throw new Error('CI cannot use connected clients. Run the scripted package checks.')
}

export function refuseConnectedAutomation(environment = process.env) {
  refuseConnectedCI(environment)
  if (!process.stdin.isTTY && !process.stdout.isTTY)
    throw new Error(
      'Connected clients require an interactive user. Use the scripted release checks for automation.',
    )
}
