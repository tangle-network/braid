# Braid 0.3.12 release notes

## Storage: a latched store names what it refused, and a lane's Braid ends

- An identifier refusal names its field and the parse's reason, for example
  `Journal event cursor is invalid: Invalid replay cursor`. It used to read only
  "Journal event contains an identifier from the wrong domain".
- `<store>.storage-failure.json` and `--record-state` carry the latched error's
  cause chain, and frame paths keep `node:internal/...` frames intact.
- With `BRAID_EXIT_ON_STORAGE_FAILURE=1`, which a fleet lane sets, a latched store
  ends the interactive process with exit code 75. Braid records state first and
  prints one line naming the refusal. Without the variable, a person's session
  keeps the read-only view.

## Analysis

- When the managed trace-analysis launcher cannot start, the message says why: no
  answer within the probe's time, the spawn's error code, or the exit code.

## Release tooling

- The provenance step waits up to 30 minutes for the registry, and the publish job's
  timeout is 45 minutes. When a publish run fails while npm already serves the
  version, the release driver prints the rerun that finishes it, reading the
  version from the release commit on GitHub.
