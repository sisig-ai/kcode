# Remote architecture

Each connection joins a client to one environment over HTTP and WebSocket. Direct access, Tailscale,
SSH, and KCode Connect change how the client reaches the server; they do not introduce a different
execution model.

## Identity is independent of the route

- An environment keeps its ID across restarts and endpoint changes. Repository identity can
  correlate clones across environments (preferring `upstream` for PR features, grouping forks by
  `origin`), but work never silently crosses environments.
- [Environment ID initialization](../../apps/server/src/environment/ServerEnvironment.ts) publishes
  atomically and retains repair state so concurrent initializers choose the same winner; do not
  sweep that recovery state as temp cleanup.
- **Routes are untrusted hints.** Only the connecting client can prove reachability. Never fall back
  to loopback when a shareable endpoint is unavailable (loopback names the client's own machine).
  Verify a direct or learned route answers as the expected environment before sending credentials,
  and never let a token paired over HTTPS downgrade to plain HTTP.
- Pull request routing trust covers the saved route set: adding or changing a route revokes trust;
  reordering does not.

## Peer links

A [peer link](../../apps/server/src/peer/PeerLinks.ts) lets one environment's agents work in another
by signing in to the target's `/mcp` as an ordinary OAuth client (`kcode-peer-link`). The receiving
side lists and revokes it in Sharing & access like any other session, and owns its expiry/renewal.

- **The web app served by one environment reads and controls linked environments through it.**
  A browser that can reach one environment uses `/api/links/proxy/<id>/...` there to reach a linked
  environment without a network route to it. The proxy trusts only that environment's own browser
  session with `access:write`, requires its own origin on mutations and upgrades, and never sends
  the link's own token. Each peer response stays isolated from the linking origin: its cookies and
  CORS headers are dropped and a `sandbox` policy without `allow-same-origin` is always added. The
  desktop app can share its own client connection to a machine with no peer link; anyone with
  `access:write` on the environment can use every machine the desktop app shares with it.
- **Mode ceilings always narrow.** Forwarded calls carry the calling agent's modes in
  `KCode-Mode-Limit`, which the receiving `/mcp` can only intersect downward with the link's approved
  access.
- **Non-full-access links are fenced by `linkOrigin`.** Threads launched by a peer link (and their
  derived forks, subagents, and spawned threads) carry an immutable `linkOrigin` stamp enforced in
  shared access rules ([`mcp/linkOrigin.ts`](../../apps/server/src/mcp/linkOrigin.ts)). Below full
  access, linked work can mutate only threads with the same origin, cannot touch projects, settings,
  scheduled tasks, or further links, and skips project setup scripts and worktree layout commands
  (in a project that declares a layout, a worktree launch or handoff for such a thread fails;
  restoring a missing folder brings back plain checkouts). Full-access links are not fenced because
  their agents already run as the receiving OS user. Being unfenced only answers who asked: a
  layout command still runs only with a person's approval of its text, and for an agent only from
  a thread in Full access, both checked in
  [`TaskFolders`](../../apps/server/src/workspace/TaskFolders.ts) at every run.
- **Namespace idempotency keys.** All callers on the linking side share one session on the receiving
  side, so idempotency keys must be hashed with the caller's namespace before forwarding.
- **A peer may run an older build, and its `/mcp` rejects unknown tool arguments.** A new argument on
  a tool one environment calls on another fails the whole call there ("Unknown arguments"), so send
  it only after the peer has shown it understands it. New result fields are safe: an older caller
  ignores them. [`SuiteRemoteSync`](../../apps/server/src/suite/SuiteRemoteSync.ts) is the pattern:
  it asks once without the new arguments and reads the answer for a field only newer builds return.
- **Clients read linked threads as standard thread streams.**
  [`PeerThreadRelay`](../../apps/server/src/peer/PeerThreadRelay.ts) proxies the same stream format
  read-only so there is no second transcript schema to maintain.

## Suite ownership lease

A Suite's shared state has exactly one writer: the machine holding its lease
([`ControlPlane.ts`](../../apps/server/src/controlPlane/ControlPlane.ts)). Artifact and memory
writes, background turns, schedules and member reports are fenced by it, so a second write path is a
bug even when it looks idempotent.

- **Epochs order by `(epoch, owner id)`, never by clocks.** Two machines that disagree compare the
  same pair, so neither needs the other's clock and reordered claims cannot make an old owner win.
  Keep the epoch trail instead of overwriting it; it is what tells a machine whose Suite it lost.
- **No automatic failover.** A silent machine keeps its Suite, because the only alternative to one
  lease is two writers. A Suite changes hands by a person's move or a person's force unlock.
- **The commit on the source is the only commit point**
  ([`ControlPlaneSource.ts`](../../apps/server/src/controlPlane/ControlPlaneSource.ts)). Drain,
  seal, export and import are undoable there, so a failure before commit leaves the Suite with the
  source and writable. After commit the target retries to completion and never aborts, and a restart
  resumes only a transfer that already reached `committing`
  ([`ControlPlaneMove.ts`](../../apps/server/src/controlPlane/ControlPlaneMove.ts)).
- **Standby copies reuse the thread handoff state.** A machine that lost a Suite marks its chat
  `departed`, which already refuses runs and renders read-only, so no second read-only flag exists
  for clients to learn.
- **Reports arrive under every address a Suite has had.** A member's machine queues its report under
  the address of the Suite it knows, which may have moved since, so the owner reads the whole epoch
  trail rather than only its own address.
- **Break-glass is human-only.** No agent can reach it and a person types the Suite's title. It takes
  an epoch above every recorded claim and announces it; a machine that still claims ownership steps
  down on hearing it, dropping what it wrote unannounced.

## Hosted web is a client

The hosted web app stores its connection catalog in the browser and connects directly to each
environment without proxying traffic. A [hosted pairing URL](../../apps/web/src/hostedPairing.ts)
puts the backend target in the query and the pairing secret in the URL fragment so the secret never
reaches the hosted origin, then strips it from history.

## Desktop previews tunnel loopback

A desktop webview for a remote environment keeps `localhost` URLs and tunnels loopback connections
through `/api/preview/tunnel` on the environment's own origin:

- **Fixed SOCKS5 proxy, not PAC.** Chromium ignores PAC scripts for loopback hosts. Use a fixed
  proxy that routes only loopback through the tunnel (excluding link-local addresses) and never
  falls back directly—a failed or disabled tunnel must error rather than silently load the
  reviewer's own localhost.
- **Media tickets and local-owner check.** Desktop main holds no environment credentials, so the
  renderer supplies a media ticket per connection (also tracking route switches). Because Chromium
  cannot authenticate to SOCKS5 and a forwarded port is a plain local port, on Linux and macOS both
  listeners serve only connections the system attributes to the current OS user (`/proc/net/tcp`
  on Linux, `lsof` on macOS), and a connection whose owner cannot be read is refused. On Windows
  the listeners do not check the owner.

## Access and process ownership are separate

- Tailscale supplies an endpoint for normal pairing; auth remains the environment's responsibility.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops a remote server only if the launcher started
  it; a server discovered already running must survive client disconnect.
- Remote servers outlive client releases. Clients negotiate features via advertised capabilities
  rather than assuming version parity. Process replacement uses the
  [update protocol](./07_server-updates.md).
