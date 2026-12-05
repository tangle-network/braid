# Braid 0.3.21 release notes

- **OpenCode setup.** Choosing OpenCode in first-run setup no longer fails with 501 not_configured. The validation probe was sending `maxVisibleOutputTokens`, and OpenCode cannot enforce that field because it has one total completion cap. The probe now sends that total cap. A visible or reasoning ceiling the profile already declares is still sent, and the bridge still refuses it.
- **Local CLI Bridge.** When discovery finds nothing accepting connections at the loopback address, Braid starts `cli-bridge` from `PATH` and waits for its health endpoint. A bridge that already answers is left alone, and Braid does not stop a bridge it started.
