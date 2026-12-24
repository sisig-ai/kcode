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
   **Max output tokens** and **Max steps per turn**.
7. Click **Add instance**. Refresh providers if the new instance has no models yet.

## Use another endpoint

Click **Custom endpoint** to clear the preset fields, then enter:

- **Base URL** (required, `http://` or `https://`): for OpenAI Compatible KCode posts
  `chat/completions` under this URL, such as `https://api.example.com/v1`; for Anthropic
  Compatible KCode posts `v1/messages` under it, such as `https://api.example.com`.
- **API key**: leave it empty only when the endpoint needs no authentication. It is stored in the
  server's secret store, stays on the host, and is redacted from other clients.
- **Authentication header** (Anthropic Compatible only): **x-api-key header** sends `x-api-key`;
  **Authorization: Bearer** sends `Authorization: Bearer`. KCode sends one header, never both.
- **Model IDs**: comma separated IDs the endpoint serves. They become custom models on the
  instance.
- **Max output tokens** and **Max steps per turn**: optional limits. An empty **Max output tokens**
  uses the endpoint's default for OpenAI Compatible and 32,000 for Anthropic Compatible. An empty
  **Max steps per turn** means 100 for both.

Changing the base URL clears a saved API key so a key is never sent to a different address. Edit
an existing instance under **Settings → Providers**: its **Runtime** section holds these fields,
and **Models** manages custom models, favorites, visibility, and order.

## Permission modes

| Mode                                  | File reads | File edits                             | Shell                            | Plan tool     |
| ------------------------------------- | ---------- | -------------------------------------- | -------------------------------- | ------------- |
| **Supervised**                        | Run        | Ask                                    | Ask                              | Not available |
| **Auto-accept edits**                 | Run        | Run, but ask inside `.git` directories | Ask                              | Not available |
| **Auto**                              | Run        | Run, but ask inside `.git` directories | Routine commands run; others ask | Not available |
| **Full access**                       | Run        | Run                                    | Run                              | Not available |
| **Plan**                              | Run        | Not available                          | Not available                    | Run           |
| Coordinator role or read-only sandbox | Run        | Not available                          | Not available                    | Not available |

Routine commands in **Auto** are simple unquoted `ls`, `pwd`, `cat`, `head`, `tail`, `wc`, or
`grep` calls whose existing path arguments stay inside the workspace roots. Anything with shell
syntax, redirection, an absolute path, `~`, or `..` asks for approval.

## Limits

- KCode tools, MCP tools, and delegation tools are not available to these agents yet.
- Image attachments are not supported.
- Automatic compaction and effort control are not available yet.
- Conversations are stored in the machine-local transcript store so KCode can resume them; the
  endpoint keeps no session.
