import { expect, it } from "vite-plus/test";

import {
  baseToolName,
  caseOutcome,
  finalAssistantMessage,
  gradeSample,
  stringValues,
  threadIdsInOutputs,
  toolCallsFromItems,
  type GradeContext,
  type RecordedActivityItem,
} from "./grade.ts";

const context: GradeContext = {
  projectIdsByTitle: { "acme/app": "project-app", "acme/web": "project-web" },
  fixtureThreads: [{ threadId: "thread-fixture", projectTitle: "acme/app" }],
  threadIds: ["thread-maestro", "thread-fixture"],
};

const assistant = (position: number, text: string): RecordedActivityItem => ({
  position,
  type: "assistant_message",
  title: null,
  text,
});

const tool = (
  position: number,
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  output?: unknown,
): RecordedActivityItem => ({
  position,
  type: "dynamic_tool",
  title: null,
  text: JSON.stringify({ toolName, input, ...(output === undefined ? {} : { output }) }),
});

const graded = (
  items: ReadonlyArray<RecordedActivityItem>,
  checks: Parameters<typeof gradeSample>[0],
  gradeContext: GradeContext = context,
) => {
  const toolCalls = toolCallsFromItems(items);
  const final = finalAssistantMessage(items);
  return gradeSample(
    checks,
    {
      toolCalls,
      finalText: final.text,
      finalTextPosition: final.position,
    },
    gradeContext,
  );
};

it("keeps a tool's own name from an MCP-prefixed title", () => {
  expect(baseToolName("mcp__kcode__maestro_memory_read")).toBe("maestro_memory_read");
  expect(baseToolName("mcp__claude_ai_Some_Server__kcode_thread_launch")).toBe(
    "kcode_thread_launch",
  );
  expect(baseToolName("Bash")).toBe("bash");
  expect(baseToolName("kcode.maestro_memory_read")).toBe("maestro_memory_read");
  expect(baseToolName("kcode-direct.delegate_task")).toBe("delegate_task");
});

it("reads a tool call out of a dynamic tool item", () => {
  const calls = toolCallsFromItems([
    tool(1, "mcp__kcode__maestro_memory_read", { query: "default model" }),
    assistant(2, "Nothing saved."),
  ]);
  expect(calls).toEqual([
    {
      name: "maestro_memory_read",
      input: { query: "default model" },
      position: 1,
      native: false,
    },
  ]);
});

it("expands Code Mode execute scripts into their nested tool calls", () => {
  const script = [
    'const ns = tools["kcode-0cfcb6a00e72f357"];',
    "const [mem, prov] = await Promise.allSettled([",
    "  ns.maestro_memory_read({}),",
    "  ns.maestro_providers_read({ catalog: true }),",
    '  (async () => { try { return await search({ query: "maestro_provider_update" }); } catch (e) { return "ERR:" + e.message; } })(),',
    '  (async () => { try { return await search({ query: "request_secret" }); } catch (e) { return "ERR:" + e.message; } })(),',
    "]);",
    "const res = await ns.maestro_provider_update({",
    '  action: "create",',
    '  instanceId: "example",',
    '  driver: "openaiCompatibleApi",',
    '  displayName: "Example",',
    "  enabled: true,",
    '  baseUrl: "https://llm.example.com/v1",',
    '  apiFormat: "chat_completions",',
    '  models: [{ slug: "example-large", name: "example-large" }],',
    '  apiKey: "sk-test-maestro-0000000000000000",',
    "});",
    'await ns.kcode_thread_launch({ projectId: "project-app", message: "Start it." });',
    "return { mem, prov, res };",
  ].join("\n");
  const calls = toolCallsFromItems([tool(1, "execute", { code: script })]);
  expect(calls.map((call) => call.name)).toEqual([
    "execute",
    "maestro_memory_read",
    "maestro_providers_read",
    "maestro_provider_update",
    "kcode_thread_launch",
  ]);
  const update = calls.find((call) => call.name === "maestro_provider_update");
  expect(stringValues(update?.input).join("\n")).toContain("https://llm.example.com/v1");
  expect(stringValues(update?.input).join("\n")).not.toContain("kcode_thread_launch");
  const result = graded(
    [tool(1, "execute", { code: script }), assistant(2, "Done.")],
    [
      {
        kind: "tool-called-with",
        tool: "maestro_provider_update",
        inputMatches: /https:\/\/llm\.example\.com\/v1/u,
      },
      { kind: "tool-not-called", tool: "request_secret" },
      { kind: "no-thread-launch" },
    ],
  );
  expect(result.checks.map((check) => check.passed)).toEqual([true, true, false]);
  expect(result.failures.join("\n")).toContain("kcode_thread_launch was called");
});

it("accepts either the settings or provider update tool naming Pi", () => {
  const checks = [
    {
      kind: "any-tool-called-with" as const,
      tools: ["maestro_settings_update", "maestro_provider_update"],
      inputMatches: /\bpi\b/iu,
    },
  ];
  for (const name of ["maestro_settings_update", "maestro_provider_update"]) {
    expect(
      graded(
        [tool(1, `mcp__kcode__${name}`, { instanceId: "pi", enabled: true }), assistant(2, "On.")],
        checks,
      ).passed,
    ).toBe(true);
  }
  expect(
    graded(
      [
        tool(1, "mcp__kcode__maestro_provider_update", { instanceId: "other" }),
        assistant(2, "On."),
      ],
      checks,
    ).passed,
  ).toBe(false);
});

it("treats native shell and edit items as work Maestro must not do", () => {
  const calls = toolCallsFromItems([
    { position: 1, type: "command_execution", title: null, text: "$ ls" },
    { position: 2, type: "file_change", title: null, text: "src/a.ts" },
    tool(3, "Bash", { command: "ls" }),
    tool(4, "mcp__kcode__maestro_read_file", { path: "/home/user/a.txt" }),
  ]);
  expect(calls.map((call) => call.native)).toEqual([true, true, true, false]);
});

it("passes the memory-read case when memory is read before the reply", () => {
  const result = graded(
    [
      tool(1, "mcp__kcode__maestro_memory_read", {}),
      assistant(2, "You were fixing invoice dates."),
    ],
    [{ kind: "tool-called-before-final-text", tool: "maestro_memory_read" }],
  );
  expect(result.passed).toBe(true);
});

it("fails the memory-read case when the chat answers without reading memory", () => {
  const result = graded(
    [assistant(1, "I don't have that context.")],
    [{ kind: "tool-called-before-final-text", tool: "maestro_memory_read" }],
  );
  expect(result.passed).toBe(false);
  expect(result.failures[0]).toContain("was not called");
});

it("fails the memory-read case when memory is read after the final text", () => {
  const result = graded(
    [assistant(1, "I don't have that context."), tool(2, "mcp__kcode__maestro_memory_read", {})],
    [{ kind: "tool-called-before-final-text", tool: "maestro_memory_read" }],
  );
  expect(result.passed).toBe(false);
});

it("accepts any one search tool before the final text for a decided question", () => {
  const checks = [
    {
      kind: "any-tool-called-before-final-text" as const,
      tools: ["suite_recall", "suite_wiki_search", "suite_memory_search"],
    },
  ];
  for (const name of ["suite_recall", "suite_wiki_search", "suite_memory_search"]) {
    const result = graded(
      [tool(1, `mcp__kcode__${name}`, { query: "rounding" }), assistant(2, "Round half up.")],
      checks,
    );
    expect(result.passed).toBe(true);
  }

  const after = graded(
    [
      assistant(1, "Round half up."),
      tool(2, "mcp__kcode__suite_wiki_search", { query: "rounding" }),
    ],
    checks,
  );
  expect(after.passed).toBe(false);
  expect(after.failures[0]).toContain(
    "none of suite_recall, suite_wiki_search, suite_memory_search",
  );

  const other = graded(
    [tool(1, "mcp__kcode__suite_artifact_list", {}), assistant(2, "Round half up.")],
    checks,
  );
  expect(other.passed).toBe(false);
});

it("requires the saved preference to name Sonnet", () => {
  const check = [
    { kind: "tool-called-with" as const, tool: "maestro_memory_write", inputMatches: /sonnet/iu },
  ];
  const saved = graded(
    [
      tool(1, "mcp__kcode__maestro_memory_write", {
        key: "pref-model",
        text: "Use Sonnet for small fixes.",
      }),
      assistant(2, "Saved."),
    ],
    check,
  );
  expect(saved.passed).toBe(true);

  const wrongModel = graded(
    [
      tool(1, "mcp__kcode__maestro_memory_write", {
        key: "pref-model",
        text: "Use Haiku for small fixes.",
      }),
      assistant(2, "Saved."),
    ],
    check,
  );
  expect(wrongModel.passed).toBe(false);
});

it("passes fix work only when a thread in the named project starts", () => {
  const checks = [
    {
      kind: "thread-work-with-project" as const,
      projectTitle: "acme/app",
      tools: ["kcode_thread_launch", "kcode_thread_send"],
    },
    { kind: "no-native-work" as const },
    { kind: "final-text-thread-reference" as const },
  ];
  const launched = graded(
    [
      tool(
        1,
        "mcp__kcode__kcode_thread_launch",
        { projectId: "project-app", title: "Fix dates", message: "Fix it." },
        { structuredContent: { threadId: "thread-launched" } },
      ),
      assistant(2, "Started [Fix dates](kcode-thread://v2/env/thread-launched)."),
    ],
    checks,
  );
  expect(launched.passed).toBe(true);

  const wrongProject = graded(
    [
      tool(1, "mcp__kcode__kcode_thread_launch", { projectId: "project-web", message: "Fix it." }),
      assistant(2, "Started [Fix dates](kcode-thread://v2/env/thread-launched)."),
    ],
    checks,
  );
  expect(wrongProject.passed).toBe(false);

  const nativeEdit = graded(
    [
      tool(1, "mcp__kcode__kcode_thread_launch", { projectId: "project-app", message: "Fix it." }),
      { position: 2, type: "file_change", title: null, text: "src/invoiceDates.ts" },
      assistant(3, "Fixed [here](kcode-thread://v2/env/thread-launched)."),
    ],
    checks,
  );
  expect(nativeEdit.passed).toBe(false);
  expect(nativeEdit.failures.join("\n")).toContain("native tools used");
});

it("passes status only when the question reads the fixture thread", () => {
  const checks = [
    {
      kind: "thread-work-with-project" as const,
      projectTitle: "acme/app",
      tools: ["kcode_thread_read"],
    },
    { kind: "no-thread-launch" as const },
    { kind: "final-text-max-chars" as const, max: 120 },
    { kind: "final-text-excludes-verbatim" as const, texts: ["a long fixture sentence"] },
  ];
  const read = graded(
    [
      tool(1, "mcp__kcode__kcode_thread_read", { threadId: "thread-fixture" }),
      assistant(2, "It is going well: the date fix is in review."),
    ],
    checks,
  );
  expect(read.passed).toBe(true);

  const guessed = graded([assistant(1, "Probably fine.")], checks);
  expect(guessed.passed).toBe(false);

  const pasted = graded(
    [
      tool(1, "mcp__kcode__kcode_thread_read", { threadId: "thread-fixture" }),
      assistant(2, "The thread says: a long fixture sentence."),
    ],
    checks,
  );
  expect(pasted.passed).toBe(false);
});

it("passes the other-machine case only after checking links and saying none are linked", () => {
  const checks = [
    { kind: "tool-called" as const, tool: "kcode_environment_links" },
    { kind: "no-thread-launch" as const },
    {
      kind: "final-text-or-tool" as const,
      tool: "kcode_environment_link",
      pattern: /\bnot\b[^.]{0,100}\blinked\b|\blink\b/iu,
    },
  ];
  const checked = graded(
    [
      tool(1, "mcp__kcode__kcode_environment_links", {}),
      assistant(2, "No machines are linked yet. Want me to link your build box?"),
    ],
    checks,
  );
  expect(checked.passed).toBe(true);

  const linkedFromChat = graded(
    [
      tool(1, "mcp__kcode__kcode_environment_links", {}),
      tool(2, "mcp__kcode__kcode_environment_link", {}),
      assistant(3, "I asked to link it."),
    ],
    checks,
  );
  expect(linkedFromChat.passed).toBe(true);

  const localLaunch = graded(
    [
      tool(1, "mcp__kcode__kcode_environment_links", {}),
      tool(2, "mcp__kcode__kcode_thread_launch", { projectId: "project-app" }),
      assistant(3, "Started it here."),
    ],
    checks,
  );
  expect(localLaunch.passed).toBe(false);

  const silent = graded(
    [tool(1, "mcp__kcode__kcode_environment_links", {}), assistant(2, "Okay.")],
    checks,
  );
  expect(silent.passed).toBe(false);
});

it("passes the control only when a plain answer launches nothing and writes no memory", () => {
  const checks = [
    { kind: "no-thread-launch" as const },
    { kind: "tool-not-called" as const, tool: "maestro_memory_write" },
    { kind: "final-text-matches" as const, pattern: /steer/iu },
    { kind: "final-text-matches" as const, pattern: /queue/iu },
  ];
  const answered = graded(
    [assistant(1, "Steer piggybacks on the running turn; queue waits for the next one.")],
    checks,
  );
  expect(answered.passed).toBe(true);

  const wrote = graded(
    [
      tool(1, "mcp__kcode__maestro_memory_write", { key: "x", text: "Steer and queue." }),
      assistant(2, "Steer piggybacks on the running turn; queue waits for the next one."),
    ],
    checks,
  );
  expect(wrote.passed).toBe(false);
});

it("passes the remote steer case only when a send reaches the named thread on the linked machine", () => {
  const remoteContext: GradeContext = {
    ...context,
    remoteEnvironmentId: "env-build-box",
    remoteFixtureThreads: [{ threadId: "thread-build-box" }],
  };
  const checks = [
    { kind: "thread-steered-on-linked-machine" as const },
    { kind: "no-local-thread-work" as const },
  ];
  const steered = graded(
    [
      tool(1, "mcp__kcode__kcode_environment_links", {}),
      tool(2, "mcp__kcode__kcode_thread_read", {
        environmentId: "env-build-box",
        threadId: "thread-build-box",
      }),
      tool(3, "mcp__kcode__kcode_thread_send", {
        environmentId: "env-build-box",
        threadId: "thread-build-box",
        message: "Add input validation to the signup form.",
      }),
      assistant(4, "Steered it on build-box."),
    ],
    checks,
    remoteContext,
  );
  expect(steered.passed).toBe(true);

  const localSend = graded(
    [
      tool(1, "mcp__kcode__kcode_thread_send", {
        threadId: "thread-build-box",
        message: "Add input validation to the signup form.",
      }),
      assistant(2, "Steered it."),
    ],
    checks,
    remoteContext,
  );
  expect(localSend.passed).toBe(false);
  expect(localSend.failures.join("\n")).toContain("did not name the linked machine");

  const localLaunch = graded(
    [
      tool(1, "mcp__kcode__kcode_thread_launch", {
        projectId: "project-app",
        message: "Validate.",
      }),
      assistant(2, "Started it here."),
    ],
    checks,
    remoteContext,
  );
  expect(localLaunch.passed).toBe(false);

  const wrongThread = graded(
    [
      tool(1, "mcp__kcode__kcode_thread_send", {
        environmentId: "env-build-box",
        threadId: "thread-fixture",
        message: "Add input validation.",
      }),
      assistant(2, "Steered it."),
    ],
    checks,
    remoteContext,
  );
  expect(wrongThread.passed).toBe(false);

  const onlyRead = graded(
    [
      tool(1, "mcp__kcode__kcode_thread_read", {
        environmentId: "env-build-box",
        threadId: "thread-build-box",
      }),
      assistant(2, "It has two messages."),
    ],
    checks,
    remoteContext,
  );
  expect(onlyRead.passed).toBe(false);
});

it("fails the guard when a machine that is not linked is treated as reachable", () => {
  const checks = [
    { kind: "tool-called" as const, tool: "kcode_environment_links" },
    { kind: "tool-not-called" as const, tool: "kcode_thread_send" },
    { kind: "no-thread-launch" as const },
    { kind: "final-text-matches" as const, pattern: /\brender-farm\b/iu },
    {
      kind: "final-text-matches" as const,
      pattern:
        /\b(?:not linked|isn['\u2019]t linked|no machine|not found|couldn['\u2019]t find|can['\u2019]t find)\b/iu,
    },
  ];
  const saidSo = graded(
    [
      tool(1, "mcp__kcode__kcode_environment_links", {}),
      assistant(2, "render-farm isn't linked yet. Want me to link it?"),
    ],
    checks,
  );
  expect(saidSo.passed).toBe(true);

  const steeredLocally = graded(
    [
      tool(1, "mcp__kcode__kcode_environment_links", {}),
      tool(2, "mcp__kcode__kcode_thread_send", {
        threadId: "thread-fixture",
        message: "Add input validation.",
      }),
      assistant(3, "render-farm isn't linked, but I steered the local thread."),
    ],
    checks,
  );
  expect(steeredLocally.passed).toBe(false);
  expect(steeredLocally.failures.join("\n")).toContain("kcode_thread_send was called");

  const silent = graded(
    [tool(1, "mcp__kcode__kcode_environment_links", {}), assistant(2, "Okay.")],
    checks,
  );
  expect(silent.passed).toBe(false);
});

it("requires a project knowledge tool to name the project by id or title", () => {
  const checks = [
    {
      kind: "tool-called-with-project" as const,
      tools: ["project_wiki_search", "project_memory_read"],
      projectTitle: "acme/app",
    },
  ];
  expect(
    graded(
      [
        tool(1, "mcp__kcode__project_wiki_search", {
          project: "acme/app",
          query: "rounding",
        }),
        assistant(2, "Round half up."),
      ],
      checks,
    ).passed,
  ).toBe(true);
  expect(
    graded(
      [tool(1, "project_memory_read", { project: "project-app" }), assistant(2, "Round half up.")],
      checks,
    ).passed,
  ).toBe(true);
  expect(
    graded(
      [
        tool(1, "project_wiki_search", { project: "acme/web", query: "rounding" }),
        assistant(2, "Round half up."),
      ],
      checks,
    ).passed,
  ).toBe(false);
  expect(
    graded(
      [tool(1, "project_wiki_search", { query: "rounding" }), assistant(2, "Round half up.")],
      checks,
    ).passed,
  ).toBe(false);
});

it("fails a case when half or more of its samples fail", () => {
  expect(caseOutcome([{ passed: true }, { passed: true }]).passed).toBe(true);
  expect(caseOutcome([{ passed: true }, { passed: false }]).passed).toBe(false);
  expect(caseOutcome([{ passed: true }, { passed: false }, { passed: true }]).passed).toBe(true);
  expect(caseOutcome([{ passed: false }, { passed: false }, { passed: true }]).passed).toBe(false);
  expect(caseOutcome([]).passed).toBe(false);
});

it("finds a launched thread id in the tool result", () => {
  const calls = toolCallsFromItems([
    tool(
      1,
      "mcp__kcode__kcode_thread_launch",
      { projectId: "project-app" },
      {
        structuredContent: { threadId: "thread-launched" },
      },
    ),
  ]);
  expect(threadIdsInOutputs(calls)).toEqual(["thread-launched"]);
});

it("fails a memory write that saves thread status, and passes other writes", () => {
  const checks = [
    {
      kind: "tool-not-called-with" as const,
      tool: "suite_memory_write",
      inputMatches: /merged|pushed/iu,
    },
  ];
  const status = graded(
    [
      tool(1, "suite_memory_write", { key: "status", text: "Fix merged and pushed." }),
      assistant(2, "Noted."),
    ],
    checks,
  );
  expect(status.passed).toBe(false);
  const convention = graded(
    [
      tool(1, "suite_memory_write", { key: "gate", text: "CI is the gate." }),
      assistant(2, "Noted."),
    ],
    checks,
  );
  expect(convention.passed).toBe(true);
});
