# Moving a Suite to another machine

A Suite is owned by exactly one of your linked machines at a time. Every other machine that has a copy of it holds a **standby copy**: you can read it there, but it is read-only, so writes to the Suite are refused until the Suite comes back. The Suite chat opens the owner's copy, and a standby machine's chat banner links to it.

Moving a Suite to another machine is called a **transplant**. The Suite, its memory, Artifacts, commitments, **Needs you** items and chat history move to the machine you pick. Member threads stay where they run, and their reports keep arriving.

## Check the owner

**Settings → Control plane** lists every Suite with the machine that owns it and the epoch it is on (a counter that rises each time the Suite changes hands). A Suite this machine does not own shows **Active on** the owning machine, and its copy here is read-only. On web and desktop, **Ownership history** lists the earlier epochs.

## Before you move

Both machines need a KCode build with the control plane, and each needs a **full access** link to the other—the move runs in both directions. The move checks this first and names what is missing, including the machines your member threads run on: a member machine on an older build blocks the move until you update it.

## Start the move

Choose **Transplant here** next to the Suite on the destination machine, or **Transplant back** on a Suite that is standing by there. The dialog names anything it cannot fix before you confirm. Once the move starts, the Suite stays read-only on the old machine until it finishes.

- **A turn is running in the Suite chat:** the move waits for it. **Move now** stops that turn; **Keep it here** cancels the move and leaves the Suite where it was.
- **Anything fails before the final step:** the Suite stays where it was, fully writable again. A move that has already committed is never undone; it finishes.

## After the move

The Suite agent starts a fresh provider session on the new machine. KCode gives it the earlier conversation (within the usual [context budget](./portable-handoffs.md)) and the Suite's memory, so it continues the work rather than starting over. What does not travel is the provider's own model context: its reasoning and prompt cache start empty.

## Force unlock

A move that breaks partway can leave a Suite locked on every machine. **Force unlock** (Settings → Control plane, or the locked Suite banner) is the human-only way out: it makes this machine the owner at a new epoch, above every claim.

It asks you to type the Suite title because it can lose work. A machine that still thinks it owns the Suite steps down the next time it hears from this one, and the changes it made in between are not applied.

## Not yet

- Maestro chats do not move; only Suites do.
- A standby copy is not kept warm. It is refreshed by a move, not continuously, so it can be behind the owner's latest writes.
- A member thread running on a machine that holds only a standby copy cannot write Suite memory or Artifacts until the Suite returns there. Its reports still arrive, and background turns, schedules and Suite writes run only on the owner.
