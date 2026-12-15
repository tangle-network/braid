# First-run confirm: the validation runs while the review is read

Two recordings of a stranger's first run, at 120x40, from the packed tarball of each build installed into an empty prefix with a fresh HOME and TMPDIR.
The driver starts `braid` in an empty project, waits for the setup review, waits 8 s as a person reading it would, and presses Enter once.

| Recording | Build | Enter to the validation's outcome |
|---|---|---|
| `read-8s-before.cast` | `main` at 6c144618 | 2.96 s |
| `read-8s-after.cast` | this change at 702acc0a | under 0.01 s by the driver's clock; the frame is 0.15 s after the key |

Both were recorded on 2026-12-15 in one Tangle Sandbox gate run (`sandbox-237ad977e717ceb4ce3fc6afa0886830`, host `9f9b8373c115`, Node 22.24.0, CLI Bridge 0.4.6, OpenCode 1.19.6).
Nothing in them is simulated.

In that Sandbox the keyless OpenCode model refused the turn ("Free usage exceeded"; the free quota is shared by the Sandbox's address), so both recordings show the refusal.
Before, Enter starts the validation and its outcome arrives about 3 s later.
After, the validation ran while the review was on screen, and Enter shows its outcome at once.
Neither run saves a selection, because neither validation passed.
With a turn that passes, the same sequencing opens the composer at once; the timing samples in the pull request cover that case.

Play one with `asciinema play artifacts/verification/first-run-confirm/read-8s-after.cast`.
