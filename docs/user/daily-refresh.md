# Daily refresh

Daily refresh gives a long-running Suite agent or Maestro conversation a clean start each day without losing what it learned.

## Turn it on

Daily refresh is off by default. Turn it on in **Settings → Maestro → Daily refresh**. While it is on, you can set:

- **Refresh time**: 04:00 by default, in the time zone below.
- **Time zone**: leave it empty to use the server's time zone.
- **Checkpoint model**: leave it on **Chat's own model** to use the model the chat already runs on, or pick another model for the checkpoint.

## What happens each day

At the refresh time, KCode waits for the chat to be quiet for half an hour. If you are still talking at 04:00, it waits until the conversation pauses. Then it writes a checkpoint of the chat: what it is working toward, what moved, the open decisions and questions, and what to pick up next.

Nothing appears in the chat overnight. The checkpoint is prepared quietly, so the sidebar does not jump and a message you send is not disturbed.

Your first turn of the day starts in a fresh session and shows a **New day · context refreshed** divider. The agent begins from the checkpoint and the recent conversation, and the checkpoint carries earlier decisions forward. The full transcript stays in the thread: scroll up, or ask the agent to read an earlier part.

The setting covers Suite agent chats and Maestro conversations. Other threads are unaffected.
