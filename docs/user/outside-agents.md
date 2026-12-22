# Outside agents

Connect external agents (Claude Code or Codex in your terminal, ChatGPT, or any other MCP client) to your KCode environment over MCP to read projects/threads, launch and message threads, and monitor events.

## Quick setup

Open the command palette (`Cmd/Ctrl+K`) and run **Use KCode in another app (MCP)** (or open **Settings → Sharing & access**), pick your app, and follow the prompts.

- Cloud assistants (like ChatGPT or Claude) require **KCode Connect** enabled on the environment.
- To also reach other machines through the same connection, [link them](./remote-access.md#link-another-environment).
- On a headless host, run `kcode mcp url` to print the running server's MCP endpoint. Use `kcode mcp url --json` to also see whether the URL uses KCode Connect.
- To copy the raw MCP endpoint (`https://<environment-address>/mcp`) of the machine you are on, use **MCP URL** in **Settings → Sharing & access**: it is the KCode Connect address when the tunnel is on, otherwise a `localhost` or `https://` address. For a saved remote environment, open its menu in **Settings → Environments → Copy MCP URL**. OAuth requires `https://` or `localhost` (plain `http://` LAN/Tailscale addresses cannot complete OAuth).

### CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http kcode https://<environment-address>/mcp
  claude mcp login kcode   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add kcode --url https://<environment-address>/mcp
  codex mcp login kcode    # add --no-browser on headless hosts
  ```
- **ChatGPT / other OAuth MCP clients**: Add a custom remote MCP server pointing to `https://<environment-address>/mcp` with **OAuth** authentication (no client ID or secret needed).

## Static API tokens

Use a token for an outside agent that cannot complete OAuth sign-in: a bot, a script, or another orchestrator. A token calls the same MCP endpoint with a bearer header.

### Create a token

1. Open **Settings → Sharing & access → API tokens** (on mobile, open the environment's settings).
2. Select **Create token**, then set:
   - **Label**: the name the chat shows on messages the token sends.
   - **Authority**: **Delegated** (default) or **Unattended**.
   - **Expires**: **Never**, **30 days**, **90 days**, or **365 days**.
3. Copy the secret and the endpoint. The secret is shown once, so store it with the agent that uses it.

The list shows when each token was created, when it expires, and when it was last used. **Revoke** stops a token at once, including event streams it still has open.

### Connect

Point the client at the environment's MCP endpoint and send the token as a bearer token:

```
URL: http://<host>:<port>/mcp
Authorization: Bearer kcode_mcp_...
```

A token works over plain HTTP on `localhost`, your LAN, or a tailnet, with no OAuth sign-in and no HTTPS:

- `http://127.0.0.1:4096/mcp`
- `http://100.x.y.z:<port>/mcp`
- `http://<machine>.<tailnet>.ts.net:<port>/mcp`

OAuth sign-in still works as before for clients that can complete it. A token is for clients that cannot.

### Keep a token secret

A token carries your access on this environment, with full access. Anyone who holds it can read your projects and threads, send messages, and change environment settings. A **Delegated** token can also approve, merge, and push when it messages a Suite. Keep the token secret, prefer a tailnet over an open LAN, and revoke it if it leaks.

### Authority

- **Delegated**: a message the token sends to Maestro or a Suite counts as your own request, so a Suite may approve, merge, or push on that turn.
- **Unattended**: a message is on your behalf, not as you, so a Suite will not approve, merge, or push on that turn.

The chat labels each message with the token's label, so you can see which client sent it.

## Orchestrating Maestro and Suites

A token lets an outside orchestrator drive Maestro and your Suites without opening their chats. Start with `kcode_fleet_status`, then use the control-plane tools:

- **Maestro** (no id needed): `maestro_status`, `maestro_read`, `maestro_send`, `maestro_wait`, `maestro_memory_read`, `maestro_memory_write`.
- **Suites** (pass `suite`): `suite_list`, `suite_get`, `suite_create`, `suite_update`, `suite_read`, `suite_send`, `suite_wait`, `suite_thread_list`, `suite_memory_read`, `suite_memory_search`, `suite_memory_write`, `suite_artifact_list`, `suite_artifact_read`, `suite_artifact_search`, `suite_artifact_write`, `suite_wiki_index`, `suite_wiki_read`, `suite_wiki_search`, `suite_kanban_list`, `suite_kanban_read`, `suite_kanban_upsert`, `suite_kanban_comment`, `suite_kanban_link`, `suite_commitment_list`, `suite_commitment_open`, `suite_commitment_update`, `suite_commitment_close`.

`suite` is the Suite's slug, such as `project-kcode` (see [Suites](./suites.md#the-suites-slug)). A Suite call carries the token's label and authority, so the rules above decide what the Suite may do on its turns. Outside agents can search a Suite's wiki, memory and Artifacts read-only by passing `suite`.

A typical loop:

1. `kcode_fleet_status` to see Maestro, the Suites, and linked environments.
2. `suite_get` for the Suite's goal, members, and open work.
3. `suite_send` with the request.
4. `suite_wait` for the turn to settle, or subscribe to events.
5. `suite_read` for the reply.

Events add `maestro.run_settled`, `suite.run_settled`, and `suite.needs_you` alongside the thread events ([MCP Events](#available-tools-and-limits)).

Maestro and Suite chats do not appear in `kcode_project_list` or `kcode_thread_list` for outside clients. Use the control-plane tools above for them.

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page (via your KCode Connect account, an already-authorized browser, or a one-time pairing code from **Settings → Sharing & access** / `kcode auth pairing create`).

A static API token skips this sign-in: its authority is set when you create it, and revoking the token ends its access.

- **Read only**: Inspect projects, threads, providers, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke anytime in **Settings → Sharing & access**.

## Available tools and limits

Tools that act as a running KCode thread (`delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*`, `kcode_worktree_handoff`) only work for agents running **inside** KCode.

- Use `kcode_thread_launch` + `kcode_thread_wait` / `kcode_thread_read` to run and follow work.
- If a launch reply is lost, call `kcode_thread_list` from the same session with the original `clientRequestId`, project and environment. Use `allProjects: true` for Scratch. An empty list can mean the launch is still in flight. Retrying `kcode_thread_launch` can start work if the first request never arrived.
- Pass `projectId` or `threadId` explicitly (or `allProjects: true` on `kcode_thread_list`).
- **MCP Events (`io.modelcontextprotocol/events`)**: Bots can poll, stream, or subscribe via HTTPS webhooks (up to 1-hour leases; latest 1,000 milestones buffered in memory) for turn, approval, guest, PR watch, and workflow events. For local webhook testing, set `KCODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on the server.

## Host scripts (`kcode thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(kcode thread start . "Find why the tests are slow")
kcode thread send "$id" "Now fix it" --wait
kcode thread show "$id"
kcode thread configure "$id" --provider codex --model gpt-5.5
kcode thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `kcode thread configure` prints a thread's provider and model. With `--provider` and `--model` (and `--option`), it saves them right away, as the `kcode_thread_configure` tool does. A running turn keeps its model, and the next turn uses the new one. A running turn blocks a provider change.
- `kcode thread list` shows a thread that asked a question as `needs input`. `kcode thread send` answers that question instead of queuing a new turn.
