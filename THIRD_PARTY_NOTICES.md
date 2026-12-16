# Third-party notices

## Published Discovery Operator

`src/profiles/discovery-operator.ts` is the project-owner-authorized release
snapshot of `tangle-network/disco`, commit
`a9424902d7fa4ef51a9bb25d6b4d2492cdf2ed0d`, path
`profiles/operators/discovery-operator.json` (the repository's historical name
`tangle-network/discovery-lab` redirects there and stays in the profile's own
provenance records). Discovery Lab remains its owner.
The project owner authorized this profile's distribution as part of Braid's
profile catalog.

The snapshot carries these resources byte for byte. Their hashes are recorded in
`extensions.discovery-operator.resourceProvenance` in the profile.

| Resource | Owner and source path | Source commit | License |
| --- | --- | --- | --- |
| `profile-authoring` | `tangle-network/agent-runtime`, `skills/profile-authoring/SKILL.md` | `b95a36ae1e3f697fc439b9911f5611490c907511` | MIT, as declared by the owner's package manifest |
| `inspect-agent-traces` | `tangle-network/traces`, `skills/inspect-agent-traces/SKILL.md` | `1a133e9bbe35e32d2ec0fc5cdc439c304eff9da4` | MIT, Copyright (c) 2026 Tangle Network |
| `operator-learning` | `tangle-network/discovery-lab`, `profiles/operators/learning.md` | `9ec4b405f8b93aecba75485aa09eca7f8d4da492` | Project-owner-authorized distribution |

Braid's distributed `LICENSE` retains the MIT permission notice and the same
Tangle Network copyright notice.

## Compiled dependencies

The published `dist` directory compiles in the JavaScript of the packages that `package.json` names in `bundleInputs`, and of their own dependencies, so an install fetches only the packages in `dependencies`.
`scripts/build-bundle.mjs` writes each compiled package's license text, or its declared license when it publishes no license file, to `dist/THIRD_PARTY_LICENSES.txt`.
The build fails when a compiled package is missing from `THIRD_PARTY_LICENSES.json`.
The build substitutes one expression in `@tangle-network/agent-eval`'s `package-version` module: the package reads its version from the `package.json` one directory above that module, which a bundle does not have, so the build writes the version it compiled in its place and fails if the expression changes.

## Other sources

Braid contains a test-only adaptation from Pi and a Windows release-proof process-control adaptation from Microsoft Aspire.

The implementation is expected to depend on and adapt behavior from the following MIT-licensed projects.

| Project | Planned use | Source inspected | License |
| --- | --- | --- | --- |
| [`@earendil-works/pi-tui`](https://github.com/earendil-works/pi/tree/master/packages/tui) | Runtime dependency for rendering, layout, input, and overlays; test-only adaptation of `test/virtual-terminal.ts` | `earendil-works/pi@a6f7317dfca61e357aee65faafe012a1be6c3734` | MIT |
| [Pi coding agent](https://github.com/earendil-works/pi/tree/master/packages/coding-agent) | Behavioral reference and possible selective adaptation of selectors, transcript components, and session-tree presentation | `earendil-works/pi@a6f7317dfca61e357aee65faafe012a1be6c3734` | MIT |
| [Kimi Code](https://github.com/MoonshotAI/kimi-code/tree/main/apps/kimi-code/src/tui) | Behavioral reference and possible selective adaptation of approval, question, queue, and modal coordination components | `MoonshotAI/kimi-code@e22479a62eed9c3b78a67b313f4332c2c0ba9670` | MIT |
| [OpenCode](https://github.com/anomalyco/opencode) | Architecture and interaction reference only | `anomalyco/opencode@32f278b48f1a495611165d8a9f1ace0b512933e2` | MIT |
| [Hermes Agent](https://github.com/NousResearch/hermes-agent/tree/main/ui-tui) | Client/runtime separation and workflow reference only | `NousResearch/hermes-agent@f88ed6c71768cdc7ea3bfa8cf62d16654792fd2a` | MIT |
| [Microsoft Aspire](https://github.com/dotnet/aspire) | Windows Job Object creation and cleanup pattern for portable release proof | `dotnet/aspire@be77aa36daf995fae0e72091141410c7082fcba3` | MIT |
| [`better-sqlite3-multiple-ciphers`](https://github.com/m4heshd/better-sqlite3-multiple-ciphers) | Pinned production SQLite binding with SQLCipher-compatible encryption | `better-sqlite3-multiple-ciphers@13.0.3` | MIT |
| [`@napi-rs/keyring`](https://github.com/Brooooooklyn/keyring-node) | Native macOS Keychain, Linux Secret Service, and Windows Credential Manager access without passing secrets through command arguments | `@napi-rs/keyring@2.0.0` | MIT |
| [Koffi](https://github.com/Koromix/koffi) | Prebuilt Node FFI for operating system `openat`, `mkdirat`, `linkat`, `renameat`, and `unlinkat` calls | `koffi@3.1.6` | MIT |

## Attribution rule

Before copied or substantially adapted code is committed, add one row below with the Braid path, source URL, immutable source commit, source path, license, and a short description of the adaptation.

| Braid path | Upstream source | Source commit | License | Adaptation |
| --- | --- | --- | --- | --- |
| `src/profiles/discovery-operator.ts` | [`tangle-network/disco`, `profiles/operators/discovery-operator.json`](https://github.com/tangle-network/disco/blob/a9424902d7fa4ef51a9bb25d6b4d2492cdf2ed0d/profiles/operators/discovery-operator.json) | `a9424902d7fa4ef51a9bb25d6b4d2492cdf2ed0d` | Project-owner-authorized distribution; mounted resources retain the licenses above | Canonical-value-preserving data export with a file-level source and authority header. |
| `test/support/virtual-terminal.ts` | [`earendil-works/pi`, `packages/tui/test/virtual-terminal.ts`](https://github.com/earendil-works/pi/blob/a6f7317dfca61e357aee65faafe012a1be6c3734/packages/tui/test/virtual-terminal.ts) | `a6f7317dfca61e357aee65faafe012a1be6c3734` | MIT, Copyright (c) 2025 Mario Zechner | Changed imports to the published Pi TUI package, applied Braid formatting, and implemented the terminal status method required by Pi TUI 1.1.0 as a no-op in the headless test terminal; production code does not include this file. |
| `src/views/tui/selector.ts` | [`earendil-works/pi`, `packages/tui/src/components/select-list.ts`](https://github.com/earendil-works/pi/blob/a6f7317dfca61e357aee65faafe012a1be6c3734/packages/tui/src/components/select-list.ts) | `a6f7317dfca61e357aee65faafe012a1be6c3734` | MIT, Copyright (c) 2025 Mario Zechner | Reuses Pi's pinned column-width and truncation calculations to mark description overflow while preserving the shared selector behavior. |
| `scripts/live-bridge/windows-job-host-source.mjs` | [`dotnet/aspire`, `src/Aspire.Cli/Processes/WindowsConsoleProcessJob.cs` and `WindowsProcessInterop.cs`](https://github.com/dotnet/aspire/tree/be77aa36daf995fae0e72091141410c7082fcba3/src/Aspire.Cli/Processes) | `be77aa36daf995fae0e72091141410c7082fcba3` | MIT, Copyright (c) .NET Foundation and contributors | Adapted atomic Job Object attachment, kill-on-close containment, and active-process drain checks for Braid's Windows release proof. |
| `test/fixtures/aws-nitro-document.cbor` | [`anchorageoss/awsnitroverifier`, `testdata/aws_nitro_document.cbor`](https://github.com/anchorageoss/awsnitroverifier/blob/2605f002296b40eadfee3c832c4826237147fa29/testdata/aws_nitro_document.cbor) | `2605f002296b40eadfee3c832c4826237147fa29` | Apache-2.0 (the upstream repository's full license text applies; it publishes no additional NOTICE file) | Public AWS Nitro COSE_Sign1 fixture used for deterministic adapter verification and mutation tests. |

The original copyright and license notice must remain with every substantial copied portion.

A dependency declared in `package.json` does not require a file-level source header, but its license must remain represented in the generated release license inventory.

W5 adds the pinned `better-sqlite3-multiple-ciphers@13.0.3`, `@napi-rs/keyring@2.0.0`, and `koffi@3.1.6` production dependencies.

It contains no copied source from these packages.

Its coordinator, storage port, credential port, and release scripts use Braid code and Node.js platform APIs around that binding.

The generated `THIRD_PARTY_LICENSES.json` inventory must include both native bindings and all of their transitive production dependencies.

The release process must fail if a copied-source header has no matching notice row or if a production dependency has an unknown or disallowed license.
