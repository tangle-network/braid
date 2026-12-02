# A code change and a quoted review

The project is a small JavaScript `slugify` function with six tests, one of which fails: accented words keep their accents.
The task was:

```text
Make the failing test pass without changing the tests.
```

Claude Code read `src/slugify.js` and `test/slugify.test.js`, edited `src/slugify.js` to normalize to NFD and drop the combining marks, and ran `npm test`.
All six tests passed, and the test file was unchanged.

Then the user asked:

```text
/ask What did this run prove, and what is still untested?
```

![Braid's review of the slugify run: three findings, all quoted, each pointing at the edit or the test file](../assets/braid-review.png)

The review listed three findings, each quoting the part of the run it rests on:

1. All six tests pass after the accent-stripping edit, including the new accents case (`Crème brûlée` becomes `creme-brulee`). It quotes the test file.
2. The fix normalizes to NFD before lowercasing, which is what the accents test exercises. It quotes the edit.
3. Still untested: inputs beyond the six cases, such as empty strings, non-Latin scripts, or characters that do not decompose under NFD. It quotes the test file.

The user pressed `p` and sent the third finding into the conversation, switched to OpenCode with `/runner opencode` and `/model zai-coding-plan/glm-5.4`, and asked it to fix the gap with a test.
OpenCode continued with the conversation, added tests for empty, non-Latin and non-decomposing input, found that the last one dropped a letter, fixed it in `src/slugify.js`, and reported all nine tests passing.

These are findings about this one recorded run, not a guarantee of general Unicode correctness.

## Capture source

The README's recordings and this screenshot come from one real session of the installed npm release of Braid, through a local CLI Bridge, on December 2, 2026.

| Recorded item | Value |
| --- | --- |
| Braid | 0.3.18, installed from npm |
| Coding agent | Claude Code 2.1.334, model `sonnet` |
| Switched to | OpenCode 1.19.6, model `zai-coding-plan/glm-5.4` |
| Tests after the first turn | 6 passed, 0 failed; test file unchanged |
| Review | 3 findings, all quoted; citation check passed |
| Tests after the switch | 9 passed, 0 failed |
| Real time before cuts | coding turn 7.5 s, review 35.3 s, OpenCode turn 229 s |

The recordings cut waiting time; the clock in their title bar shows real elapsed time.
They show one completed task, one review and one switch. They do not establish typical latency, cost, or the same behavior on every agent.
