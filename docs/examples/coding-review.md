# A code change and a quoted review

The project is a small JavaScript `slugify` function with six tests, one of which fails: accented words keep their accents.
The task was:

```text
Make the failing test pass without changing the tests.
```

Claude Code read `src/slugify.js` and `test/slugify.test.js`, edited `src/slugify.js` to normalize to NFD and remove combining marks, and ran `npm test`.
All six tests passed, and the test file was unchanged.

Then the user asked:

```text
/ask What did this run prove, and what is still untested?
```

![Braid's review of the slugify run: three findings, all quoted, each pointing at the edit or the test file](../assets/braid-review.png)

The review listed three findings, each quoting the part of the run it rests on:

1. The final `npm test` run passed all 6 tests with 0 failures, including "joins words with a dash" and "removes accents", after the accent-stripping edit. It quotes the test run.
2. The tests cover joining words with a dash, lowercasing, collapsing punctuation, trimming dashes, digits and accent removal, and the edit added NFD normalization for accents. It quotes the test file.
3. Still untested: empty or non-string input, non-Latin scripts (the regex strips anything outside a-z0-9), and other edge cases; only the six example cases ran. It quotes `src/slugify.js`.

The user pressed `p` and sent the third finding into the conversation, switched to OpenCode with `/runner opencode` and `/model zai-coding-plan/glm-5.4`, and asked it to fix the gap with a test.
OpenCode continued with the conversation. Non-string input now throws a `TypeError`, non-Latin letters are kept through Unicode-aware character classes, and three new tests covering these cases and empty input pass, 9 of 9.

These are findings about this one recorded run, not a guarantee of general Unicode correctness.

## Capture source

The README's recordings and this screenshot come from one real session of the installed npm release of Braid, through a local CLI Bridge, on December 2, 2026.

| Recorded item | Value |
| --- | --- |
| Braid | 0.3.19, installed from npm |
| Coding agent | Claude Code 2.1.334, model `sonnet` |
| Switched to | OpenCode 1.19.6, model `zai-coding-plan/glm-5.4` |
| Tests after the first turn | 6 passed, 0 failed; test file unchanged |
| Review | 3 findings, all quoted; citation check passed |
| Tests after the switch | 9 passed, 0 failed |
| Real time before cuts | coding turn 6.4 s, review 18.8 s, OpenCode turn 125 s |

The recordings cut waiting time; the clock in their title bar shows real elapsed time.
They show one completed task, one review and one switch. They do not establish typical latency, cost, or the same behavior on every agent.
