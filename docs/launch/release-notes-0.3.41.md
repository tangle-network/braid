# Braid 0.3.41 release notes

An agent that crashes while it works starts again by itself and finishes the turn. If Claude Code or Codex exits or is killed in the middle of an answer, Braid keeps what it already said, tells you it was started again, and the agent carries on in the same conversation. You don't need to send anything.

- It is started again at most three times in one turn. After that Braid says that the conversation is kept and that your next message carries on.
- The agent is told what happened, so it checks what its last step did before it repeats it.
- It starts again only after everything it had started has ended, so no work runs twice. If that can't be proven, Braid says so.
- On a machine without cgroups, such as some containers, a server that a one-off command left running now stops when that command ends.

An agent that hangs no longer blocks you. After an hour of complete silence with a message waiting, Braid ends the run itself, says so, and answers your message in the same conversation. It leaves alone an agent that is running a command, has a background job, or is waiting for your answer.

One conversation stays one session:

- A message you send while a background job runs reaches the agent that started the job. It no longer opens a second one beside it.
- A run that is quiet because a job is still working no longer ends as failed.
- After you cancel a turn, your next message continues the same session with everything said before.
- When the bridge can't tell how a run ended, Braid shows it as unknown. The next message waits instead of starting beside an agent that may still work.
- A short last answer such as "12" is no longer dropped because an earlier line contained the same characters.
- When a job ends and Claude Code goes on by itself, its tool calls keep the permission you gave. They were refused as if you had said no.

The screen says less and means more:

- An approval you already gave in advance no longer prints a warning before every tool call. The run's activity still lists each one.
- An action that isn't available says why and what to do instead.

Braid now installs CLI Bridge 0.4.17: 0.4.15 plus cli-bridge #617 to #620 and the restart.

## Install or update

```sh
npm install --global @tangle-network/braid@0.3.41
braid
```
