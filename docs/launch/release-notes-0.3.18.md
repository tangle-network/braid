# Braid 0.3.18 release notes

Switching runner or model mid-conversation now carries the conversation to the new agent. This release also replaces 0.3.17, whose release record is incomplete.

- **Runner and model switches carry the conversation.** Before, `/runner opencode` or `/model <model>` followed by a send started the new agent with only that turn's text. Now the send moves the conversation into the new agent's session first, the same way `/fork --runner` does, and the transcript shows `↳ Continued on <Agent> with this conversation`. Reasoning is left out. Each tool call travels as readable text: what was requested (`Tool request: Bash npm test`), what an edit changed, and the outcome (`Tool result (exit 0): …`), redacted and cut to 2 KiB each. If anything else can't be carried, or the connection can't transfer a conversation, Braid refuses the send with the reason and suggests `/fork --runner` to preview what would carry over.
- **`/ask` findings are called quoted.** A finding is marked `quoted` when its cited excerpt appears in the run it reviews. The mark means the quote is real, not that the claim was judged true. Exports that say `supported` import as `quoted`.
- **Skill comparisons name the check.** The skill-eval preference now says it compares the check's verdicts, not a blind judge's.
- **Removed: `/learn learner`, `/profile learn` and `/runner advice`.** They took no measured input. `/learn` still proposes, measures, promotes, voids and rolls back.
- **Release integrity.** A publish now runs only while main's head is the commit it publishes, because npm provenance records that head as the source. A release also locks main from the candidate until the publish starts.

## What happened to 0.3.17

0.3.17 is on npm, but its release record is incomplete. 0.3.18 supersedes it; install 0.3.18.

- The 0.3.17 package was built from commit 40c9c0c1. Its candidate, live-evidence and install checks passed on that commit.
- Its npm provenance names commit f9a5f253 instead, because main moved while the release ran. Provenance records the commit main pointed at when the publish started, not the commit that was built.
- The release's last check caught the mismatch and stopped. 0.3.17 has no final endorsement, no `v0.3.17` tag and no GitHub release.
- 0.3.18 is built and published from the same commit, and its provenance names that commit.
