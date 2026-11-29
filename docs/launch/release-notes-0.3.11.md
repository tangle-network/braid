# Braid 0.3.11 release notes

## Storage: a latched failure names the write that failed

- When a write fails, Braid latches read-only and the terminal shows the failure's
  message. It now also records where the failure came from: the error's name, its
  redacted message and up to 24 call frames, each path cut to its package part
  (`src/…`, `dist/…`, `node_modules/<package>/…`). The durable runtime writes it,
  owner-only, beside the store as `<store>.storage-failure.json`, and
  `--record-state` carries it as `storageFailureDiagnostic`. An intermittent latch
  that named no caller (#261) could not be traced from its message alone.
