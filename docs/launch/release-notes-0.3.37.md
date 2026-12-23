# Braid 0.3.37 release notes

When Claude Code takes a turn of its own, for example after a background job ends, your next message used to be refused and you had to send it again. Braid now sends it once more itself and carries on in the same conversation, ahead of any queued message.

- If that send is refused too, or cannot be sent, Braid tells you to send it.
- If you selected another profile or connection in the meantime, Braid asks you to send it.
- If the conversation was lost, for example after a Bridge restart, Braid does not send it by itself.

This needs a CLI Bridge that can continue from where the agent now is. With one that cannot, Braid does not send the message by itself.

Text after `/steer`, `/interactive`, `/ask` and `/feedback` now reaches the agent as you typed it. Quotes and backslashes used to be removed, and an apostrophe, as in `/steer don't edit the tests`, was refused with "Unclosed quote in command".

## Install or update

```sh
npm install --global @tangle-network/braid@0.3.37
braid
```
