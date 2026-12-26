# OpenAI Compatible and Anthropic Compatible

These providers call an OpenAI Chat Completions or Anthropic Messages endpoint directly over
HTTPS. KCode runs the agent loop itself, so there is no CLI to install, update, or sign in on the
host. Use them for endpoints such as Fireworks Nexus or any hosted or local compatible API.

Add one instance per endpoint and key under **Settings → Providers → Add provider**. Both types
are listed up front and have no default instance.

## Add Fireworks Nexus

1. Open **Settings → Providers**, choose the environment, and click **Add provider**.
2. Choose **OpenAI Compatible** or **Anthropic Compatible**.
3. On the **Identity** step, set the instance label and ID, then click **Next**.
4. On the **Config** step, **Quick fill** selects **Fireworks Nexus** by default. It fills the base
   URL (`https://api.fireworks.ai/inference/v1` for OpenAI Compatible, or
   `https://api.fireworks.ai/inference` for Anthropic Compatible) and the model ID `auto` named
   Nexus Auto. For Anthropic Compatible it fills **Authentication header** with
   **Authorization: Bearer**; real Anthropic endpoints usually use **x-api-key header**. Click
   **Fireworks Nexus** again if you changed the endpoint.
5. Paste your Fireworks API key into **API key**.
6. Keep **Model IDs** at `auto`, or list other model IDs separated by commas. Optionally set
   **API** (OpenAI Compatible only), **Max output tokens**, **Context window (tokens)** and
   **Max steps per turn**.
7. Click **Add instance**. Refresh providers if the new instance has no models yet.

## Use another endpoint

Click **Custom endpoint** to clear the preset fields, then enter:

- **Base URL** (required, `http://` or `https://`): for OpenAI Compatible KCode posts
  `chat/completions` under this URL, such as `https://api.example.com/v1`, or `responses` when
  **API** is **Responses API**; for Anthropic Compatible KCode posts `v1/messages` under it, such
  as `https://api.example.com`.
- **API key**: leave it empty only when the endpoint needs no authentication. It is stored in the
  server's secret store, stays on the host, and is redacted from other clients.
- **API** (OpenAI Compatible only): **Chat Completions** is the default. Choose **Responses API**
  if the endpoint supports that API.
- **Authentication header** (Anthropic Compatible only): **x-api-key header** sends `x-api-key`;
  **Authorization: Bearer** sends `Authorization: Bearer`. KCode sends one header, never both.
- **Model IDs**: comma separated IDs the endpoint serves. They become custom models on the
  instance.
- **Max output tokens**, **Context window (tokens)** and **Max steps per turn**: optional limits.
  An empty **Max output tokens** uses the endpoint's default for OpenAI Compatible and 32,000 for
  Anthropic Compatible. An empty **Context window** uses what the endpoint reports, or 128,000. An
  empty **Max steps per turn** means 250 for both.

Changing the base URL clears a saved API key so a key is never sent to a different address. Edit
an existing instance under **Settings → Providers**: its **Runtime** section holds these fields,
and **Models** manages custom models, favorites, visibility, and order.

## Let Maestro set it up

Ask Maestro to add, change, turn off, or remove a provider on this machine or a linked machine, for
example:

> Set up an OpenAI Compatible provider for https://llm.example.com/v1 with the model
> example-large. Call it Example.

If you did not give an API key, Maestro asks for it in a private card. A key typed into the chat
stays in that chat's history, so the private card is the better way. A key saved this way is
stored only on the machine that runs the provider.

## Permission modes

| Mode                                  | File reads | File edits                             | Shell                            | Web           | Plan tool     |
| ------------------------------------- | ---------- | -------------------------------------- | -------------------------------- | ------------- | ------------- |
| **Supervised**                        | Run        | Ask                                    | Ask                              | Ask           | Not available |
| **Auto-accept edits**                 | Run        | Run, but ask inside `.git` directories | Ask                              | Ask           | Not available |
| **Auto**                              | Run        | Run, but ask inside `.git` directories | Routine commands run; others ask | Run           | Not available |
| **Full access**                       | Run        | Run                                    | Run                              | Run           | Not available |
| **Plan**                              | Run        | Not available                          | Not available                    | Follows mode  | Run           |
| Coordinator role or read-only sandbox | Run        | Not available                          | Not available                    | Not available | Not available |

Routine commands in **Auto** are simple unquoted `ls`, `pwd`, `cat`, `head`, `tail`, `wc`, or
`grep` calls whose existing path arguments stay inside the workspace roots. Anything with shell
syntax, redirection, an absolute path, `~`, or `..` asks for approval. A **Web** approval names the
site to fetch or the search query. In **Plan** mode, **Web** asks or runs according to the selected
permission mode.

## Web tools

KCode gives these providers two tools for looking things up outside the workspace. They need no
API key or extra setup.

- **`web_search`** searches the web and returns titles, links, and short snippets. Queries go to
  DuckDuckGo, and to Bing when DuckDuckGo blocks or fails. Those services see the query, so do not
  put secrets in it. Searches run one at a time.
- **`web_fetch`** fetches a page and returns its readable text in parts of up to 40,000 characters.
  It cannot reach local or private addresses such as `localhost` or your network. GitHub blob links
  are fetched as raw files. When KCode asks before a fetch, a redirect to another site is not
  followed, and the model has to ask for that address.

Searched and fetched text is treated as reference information, not as instructions. Web tools are
not available to Maestro and Suite agents or in a read-only sandbox.

## KCode tools, MCP tools, and images

- **KCode tools**: Threads, project and Suite tools, delegation, previews, devices, and other
  KCode tools work in these providers. KCode lists a core set of tools and finds the rest when the
  model searches for them.
- **MCP servers**: Servers in **Settings → Tools**, including servers the environment inherits or
  a project adds, work in these providers. The model sees each tool as
  `mcp__<server>__<tool>`. A server must use MCP protocol version 2025-03-26 or newer.
- **MCP permissions**: Your servers' tools run in **Full access**. In **Supervised**,
  **Auto-accept edits**, and **Auto** they ask before each call. In **Plan** mode read-only tools
  ask and other tools are denied; in a read-only sandbox they are denied. KCode's own tool server
  runs its tools in **Plan** and other modes and limits them by the current mode; in a read-only
  sandbox only its read-only tools run. An approval request from KCode's own tools always goes
  to the person.
- **Coordinator roles**: Maestro and Suite agents can use KCode tools and your MCP servers, but
  their built-in file and shell tools stay denied.
- **Images**: Attach or paste PNG, JPEG, GIF, or WebP images in a message. KCode sends the
  newest images that fit in one request to the model.

## Context, reasoning, and fork

- **Compaction**: KCode compacts the conversation automatically at 80% of the model's context
  window, or when the endpoint reports that the conversation is too large. Use `/compact` to
  compact now. A summary is appended to the thread; earlier messages stay in history, so rollback
  and fork still work. Set **Context window (tokens)** on the instance to override the window the
  endpoint reports; otherwise KCode uses the endpoint's value or 128,000.
- **Reasoning effort**: Each model has a **Reasoning** setting: **Provider default**, **Off**,
  **Low**, **Medium**, **High**, **Extra high**, or **Max**. **Provider default** uses the
  endpoint's default. If the endpoint rejects the setting, KCode retries without it.
- **Long replies and dropped connections**: When a reply reaches the output limit or comes back
  empty, KCode tells the model what was cut and continues in the same turn, up to a few times in a
  row. If reasoning used up the reply or ran on without producing text, KCode stops it early and
  asks for less reasoning for the rest of that turn. When the connection drops, KCode sends the
  request again. Send "Continue" if a turn still stops and it picks up from there. A higher **Max
  output tokens** or a lower **Reasoning** setting makes this less likely.
- **Step limit**: A turn can make up to 250 model calls by default. KCode warns the model before
  the limit and asks for a final answer on the last step. Set **Max steps per turn** to change it.
- **Fork**: Fork a thread or fork from a turn. The new thread starts with a copy of the source
  thread's messages up to that turn, including any compaction summary.

Conversations are stored in the machine-local transcript store so KCode can resume them; the
endpoint keeps no session.

## Limits

- Images that tools return stay in memory for the current session. After a restart or a fork they
  show as a text line instead.
- MCP servers must speak protocol version 2025-03-26 or newer.
