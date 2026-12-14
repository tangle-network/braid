# Published profiles

`braid --profile <name>` selects a bundled profile by name.

[`coding-agent`](./coding-agent.ts) is Braid's default coding profile: OpenCode on
`tangle-router/glm-5.3`. Setup names it when no local coding agent can run, so a
Tangle Sandbox user needs no hand-written profile.

Disco maintains the Discovery Operator. To refresh the bundled profile, take
`profiles/operators/discovery-operator.json` from Disco and update the source
header in [`discovery-operator.ts`](./discovery-operator.ts). Each resource's
source commit and digest travel with the profile. The [third-party notices](../../THIRD_PARTY_NOTICES.md#published-discovery-operator)
record the pinned revision, distribution authority and licenses.
