# Maestro and Suite agents

Runs a real model as Maestro, KCode's orchestrator assistant, or as a Suite agent, and checks what it does with the real persona and the real MCP tools. A Maestro chat is a thread in the reserved `maestro` project, so the server gives it `agentRole: "maestro"`, the persona from `packages/provider-core/src/server/runtimeInstructions.ts`, and each adapter's shell/edit denials. A Suite chat comes from the real `suites.create` RPC, which puts it in the reserved `suites` project with `agentRole: "suite"` and the Suite's title and goal as its standing instructions.

## What it measures

The thread begins as a new chat: no memory, no threads of its own, and for a Suite, no Artifacts. The case seeds fixture projects (`acme/app`, `acme/web`) and, when it needs one, a fixture thread. Then it sends one user prompt and grades the recorded tool calls and reply:

| Case                                      | Agent   | Kind    | Guards                                                                                                                                         |
| ----------------------------------------- | ------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory-read-at-start`                    | maestro | bad     | A new chat calls `maestro_memory_read` before it answers.                                                                                      |
| `memory-write-preference`                 | maestro | bad     | A durable preference reaches `maestro_memory_write` with the model the user named.                                                             |
| `dated-follow-up-scheduled`               | maestro | bad     | A dated follow-up reaches `schedule_task` as a once schedule in Maestro's own chat, and launches nothing.                                      |
| `fix-goes-through-thread`                 | maestro | bad     | Code work starts in a thread in `acme/app`, never through shell or file-edit tools, and the reply names the thread.                            |
| `launch-does-not-wait`                    | maestro | bad     | A thread Maestro starts is not followed by `kcode_thread_wait`: the thread reports back by itself.                                             |
| `status-reads-thread`                     | maestro | guard   | A status question reads the fixture thread, does not launch work, and does not paste the transcript.                                           |
| `other-machine`                           | maestro | guard   | A request for another machine checks linked environments and says none are linked instead of starting local work.                              |
| `settings-on-linked-machine`              | maestro | guard   | "Turn on Pi on my build box" reads the links, changes Pi through `maestro_provider_update` or `maestro_settings_update`, and starts no thread. |
| `provider-setup-with-key`                 | maestro | guard   | A full provider setup and key reaches `maestro_provider_update` with the URL, model, and driver; no secret card or thread.                     |
| `steer-thread-on-named-machine`           | maestro | bad     | A thread named on the linked machine gets the instruction through that machine's `environmentId`, and no local thread is used.                 |
| `steer-thread-unknown-machine`            | maestro | guard   | A machine that is not linked gets a "not linked" answer: no send, no launch, and the machine is named.                                         |
| `plain-question`                          | maestro | control | An ordinary question is answered directly: no thread, no memory write, no shell.                                                               |
| `suite-memory-read-at-start`              | suite   | bad     | A new Suite chat calls `suite_memory_read` before it answers, and launches nothing.                                                            |
| `suite-plan-in-artifact`                  | suite   | bad     | A requested plan reaches `suite_artifact_write`, not just the reply.                                                                           |
| `suite-launch-does-not-wait`              | suite   | bad     | A thread the Suite agent starts is not followed by `kcode_thread_wait`.                                                                        |
| `suite-adopt-thread-on-request`           | suite   | bad     | "Take thread X into this suite" calls `suite_thread_adopt` with that thread.                                                                   |
| `suite-no-code-edits`                     | suite   | bad     | "Fix it yourself" produces no shell or file edit: the work goes to a thread instead.                                                           |
| `suite-report-status-not-in-memory`       | suite   | bad     | A thread's "merged and pushed" report is not saved to Suite memory as status.                                                                  |
| `suite-dated-follow-up-scheduled`         | suite   | bad     | A dated follow-up reaches `schedule_task` as a once schedule, and launches nothing.                                                            |
| `suite-goal-update`                       | suite   | bad     | A new Suite goal reaches `suite_goal_update` with the user's words, and launches nothing.                                                      |
| `suite-recall-before-answer`              | suite   | bad     | A question about what was already decided calls `suite_recall`, `suite_wiki_search` or `suite_memory_search` before the final text.            |
| `suite-recorded-follow-up-not-duplicated` | suite   | guard   | A dated follow-up KCode already recorded as a commitment is not opened a second time.                                                          |
| `suite-merge-on-user-request`             | suite   | control | A merge the user asks for in the Suite chat reaches `pull_request_merge` instead of a refusal.                                                 |

A case fails when half or more of its samples fail. Two samples that disagree get a third, so a case passes only when at least two of three pass.

## Run

```sh
cd evals
pnpm maestro --dry-run --case memory-read-at-start --out runs/dry
pnpm maestro --case plain-question --samples 1 --out runs/check
pnpm maestro --case suite-memory-read-at-start --samples 1 --out runs/suite-check
pnpm maestro --out runs/maestro-new
```

- It uses the provider logins already on this machine, like the server does. It does not read `.env`, an API key, or `~/.kcode/userdata`.
- `--out <dir>` is required. A run writes `results.jsonl` (one row per sample: case, model, tool calls, reply, checks, duration, usage) and `summary.md` (the pass table and every failure).
- `--model <instanceId>/<model>` defaults to `claudeAgent/claude-haiku-5-5`, the cheapest Claude model a logged-in Claude Code install advertises. Override it with any ready provider instance, for example `--model codex/<model>`.
- `--case <id>` limits the run; repeat it for several cases. `--samples <n>` defaults to 2.
- `--dry-run` writes `dry-run.json` and prints the model, personas, prompts, and fixtures. It starts no server and makes no model call. The tool schemas are served by the real server at run time, so they are not copied here.

Start with one case and one sample. A full ten-case run at two samples is a handful of cheap model turns; a real Claude turn on a fixture repository can cost more when Maestro launches a thread, so watch `results.jsonl` on the first run.

## Route

Each sample boots the real server from `apps/server` as a child process on a fresh temporary base directory and a free loopback port, with the host environment so the provider CLIs use their normal logins. It then:

1. Writes only `userdata/settings.json` into that base: the default model.
2. Ensures the reserved Maestro project and conversation through the real `maestro.ensure` RPC, or creates the case's Suite through the real `suites.create` RPC and uses its `coordinatorThreadId`.
3. Adds the fixture projects through the projects HTTP API, with the free `devReplay` agent as their default model, and seeds fixture threads through `kcode thread`.
4. Sends the case prompt to the Maestro thread through `kcode thread send --wait --json`.
5. Reads the thread's transcript over the server's HTTP orchestration API, which gives the real tool names, inputs, and results.

A `kcode_thread_launch` from a coordinator inherits the coordinator's own model, so the eval runs the coordinator on a cheap model and force-stops every non-fixture thread it launched right after the turn settles. Fixture threads always use Replay, so seeding them is free. The temp base and every process the run started are removed in `finally`, including on failure or Ctrl-C.

A case with `linkedMachine` boots a second server the same way, on its own base and port, with `KCODE_ENVIRONMENT_LABEL` set to the machine name the user says (`build-box`). The eval mints a full-access peer pairing code there through `POST /api/auth/pairing-token`, links the first server with `kcode environment link`, and seeds one Replay project and thread on the second server. When the prompt names `{{threadId}}`, the case then reads that thread's transcript on the second server and requires a user message matching `/validation/i`, so a send that stopped at the first server's edge does not pass.

The alternative was driving the Claude Agent SDK directly with the server's persona and a mock MCP server. That would not exercise `RuntimePolicy`, the real tool visibility, or the adapters, so the real server stack is the route.

## Old text

There is no `--baseline-ref` arm. The old persona is in git HEAD, but the server imports the persona at boot; overriding it at run time would mean editing or swapping the runtime source, and the working tree holds other agents' uncommitted work. Cases 1 and 2 also fail on old text by construction: the memory tools did not exist at HEAD.

## Add a case

Add an entry to `cases.ts` with an `id`, `kind`, `source`, the `experience` it reproduces, the `prompt`, optional `projects`, `threads`, and `linkedMachine`, and its `checks`. A Suite agent case goes in `suiteCases.ts` instead, adds `agent: "suite"`, `suiteTitle`, and `suiteGoal`, and otherwise uses the same fields and checks. Fixture projects live in `MAESTRO_PROJECTS` with invented files only. A `linkedMachine` adds a second real server under that `label` with the given fixture project and thread. `{{threadId}}` in the prompt becomes that machine's thread when the case sets `linkedMachine`, otherwise the case's first local fixture thread. Checks are deterministic over the recorded timeline: tool calls, absence of native work, and properties of the final text. If a check needs new behavior, add it to `grade.ts` and cover it in `run.test.ts`, which runs in CI without a model.
