# Braid 0.3.10 release notes

## Canary: observe reads the sessions fleet lanes run

- `braid canary observe` now finds a session whose brief a coordinator sent through a
  CLI Bridge. Such a brief arrives as an injected turn (Claude Code records
  `entrypoint: "sdk-cli"`), and observe read only the turns a person typed. Every
  fleet lane's assignment therefore matched no session, and its procedure mistakes,
  tokens and time read null. Observe now reads the assignment line from typed and
  injected turns.

## Dependencies

- Agent Eval 2.0.21: a session record carries the user messages a harness or caller
  injected, each with its actor, beside the turns a person typed.
