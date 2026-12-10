import { describe, expect, it } from "vite-plus/test";
import {
  MessageId,
  RunId,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadStreamItem as StreamItem,
  type OrchestrationV2TurnItem,
  type ProviderApprovalDecision,
  type ProviderUserInputAnswers,
  type SecretRequestAnswerInput,
  type ServerConfig,
} from "@kcode/contracts";

import { makeStyle, stripAnsi, visibleWidth } from "./ansi.ts";
import {
  createMaestroApp,
  type MaestroAppSession,
  type MaestroScheduler,
  type MaestroTerminal,
} from "./interactive.ts";

class FakeScheduler implements MaestroScheduler {
  now = 0;
  private nextId = 1;
  private readonly timers = new Map<
    number,
    { run: () => void; at: number; interval: number | null }
  >();

  readonly setTimeout = (run: () => void, millis: number): unknown => {
    const id = this.nextId++;
    this.timers.set(id, { run, at: this.now + millis, interval: null });
    return id;
  };
  readonly clearTimeout = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };
  readonly setInterval = (run: () => void, millis: number): unknown => {
    const id = this.nextId++;
    this.timers.set(id, { run, at: this.now + millis, interval: millis });
    return id;
  };
  readonly clearInterval = (handle: unknown): void => {
    this.timers.delete(handle as number);
  };

  tick(millis: number): void {
    const target = this.now + millis;
    for (;;) {
      let dueId: number | null = null;
      let dueAt = Number.POSITIVE_INFINITY;
      for (const [id, timer] of this.timers) {
        if (timer.at <= target && timer.at < dueAt) {
          dueId = id;
          dueAt = timer.at;
        }
      }
      if (dueId === null) break;
      const timer = this.timers.get(dueId)!;
      this.now = timer.at;
      if (timer.interval === null) this.timers.delete(dueId);
      else timer.at += timer.interval;
      timer.run();
    }
    this.now = target;
  }
}

class FakeTerminal implements MaestroTerminal {
  readonly writes: string[] = [];
  columns = 60;
  rows = 20;
  private inputCallback: ((chunk: string | Uint8Array) => void) | null = null;
  private resizeCallback: (() => void) | null = null;

  readonly write = (text: string): void => {
    this.writes.push(text);
  };
  readonly onInput = (callback: (chunk: string | Uint8Array) => void): (() => void) => {
    this.inputCallback = callback;
    return () => undefined;
  };
  readonly onResize = (callback: () => void): (() => void) => {
    this.resizeCallback = callback;
    return () => undefined;
  };
  emit(chunk: string): void {
    this.inputCallback?.(chunk);
  }
  resize(): void {
    this.resizeCallback?.();
  }
  get text(): string {
    return this.writes.join("");
  }
  get plain(): string {
    return stripAnsi(this.text);
  }
}

const fakeConfig = {
  hostname: "test-host",
  providers: [
    {
      instanceId: "codex",
      displayName: "Codex",
      enabled: true,
      models: [
        {
          slug: "gpt-test",
          name: "GPT Test",
          isDefault: true,
          isCustom: false,
          capabilities: null,
        },
        { slug: "gpt-mini", name: "GPT Mini", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    },
  ],
  settings: { defaultModelSelection: null },
} as unknown as ServerConfig;

class FakeSession implements MaestroAppSession {
  readonly threadId = "thread-1";
  readonly origin = "http://127.0.0.1:3773";
  readonly label = "127.0.0.1:3773";
  readonly local = true;
  readonly sent: Array<{ text: string; activeRunId?: string }> = [];
  readonly interrupts: string[] = [];
  readonly approvals: Array<{ requestId: string; decision: ProviderApprovalDecision }> = [];
  readonly answers: Array<{ requestId: string; answers: ProviderUserInputAnswers }> = [];
  readonly dismissals: string[] = [];
  readonly secrets: Array<{ turnItemId: string; answer: SecretRequestAnswerInput["answer"] }> = [];
  readonly models: string[] = [];
  readonly advisors: string[] = [];
  readonly newThreads: string[] = [];
  readonly fetchedItems: string[] = [];
  turnItemToReturn: OrchestrationV2TurnItem | null = null;

  readonly sendMessage = (
    text: string,
    options?: { readonly activeRunId?: string },
  ): Promise<{ readonly messageId: string }> => {
    this.sent.push({
      text,
      ...(options === undefined ? {} : { activeRunId: options.activeRunId }),
    });
    return Promise.resolve({ messageId: "msg-1" });
  };
  readonly interrupt = (runId: string): Promise<unknown> => {
    this.interrupts.push(runId);
    return Promise.resolve({ sequence: 1 });
  };
  readonly respondToApproval = (
    requestId: string,
    decision: ProviderApprovalDecision,
  ): Promise<unknown> => {
    this.approvals.push({ requestId, decision });
    return Promise.resolve({ sequence: 2 });
  };
  readonly answerUserInput = (
    requestId: string,
    answers: ProviderUserInputAnswers,
  ): Promise<unknown> => {
    this.answers.push({ requestId, answers });
    return Promise.resolve({ sequence: 3 });
  };
  readonly dismissUserInput = (requestId: string): Promise<unknown> => {
    this.dismissals.push(requestId);
    return Promise.resolve({ sequence: 4 });
  };
  readonly answerSecret = (
    turnItemId: string,
    answer: SecretRequestAnswerInput["answer"],
  ): Promise<unknown> => {
    this.secrets.push({ turnItemId, answer });
    return Promise.resolve(undefined);
  };
  readonly setModel = (selection: {
    readonly instanceId: unknown;
    readonly model: string;
  }): Promise<unknown> => {
    this.models.push(`${String(selection.instanceId)}/${selection.model}`);
    return Promise.resolve({ sequence: 5 });
  };
  readonly setAdvisor = (advisor: { readonly mode: string }): Promise<unknown> => {
    this.advisors.push(advisor.mode);
    return Promise.resolve({ sequence: 6 });
  };
  readonly listGlobalSkills = (): Promise<readonly { slug: string }[]> =>
    Promise.resolve([{ slug: "morning", name: "Morning", description: "Start the day" }]);
  readonly loadOlderHistory = (): Promise<{
    items: readonly { item: OrchestrationV2TurnItem }[];
    nextCursor: string | null;
    hasMoreHistory: boolean;
  }> => Promise.resolve({ items: [], nextCursor: null, hasMoreHistory: false });
  readonly newThread = (): Promise<string> => {
    this.newThreads.push("new");
    return Promise.resolve("thread-2");
  };
  readonly serverConfig = (): Promise<ServerConfig> => Promise.resolve(fakeConfig);
  readonly getTurnItem = (id: string): Promise<OrchestrationV2TurnItem | null> => {
    this.fetchedItems.push(id);
    return Promise.resolve(this.turnItemToReturn);
  };
}

function turnItem(fields: Record<string, unknown>): OrchestrationV2TurnItem {
  return {
    id: "item-1",
    threadId: "thread-1",
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: null,
    ...fields,
  } as unknown as OrchestrationV2TurnItem;
}

function runItem(status: string): OrchestrationV2Run {
  return {
    id: "run-1",
    threadId: "thread-1",
    ordinal: 1,
    status,
    userMessageId: MessageId.make("msg-1"),
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-test" },
    providerThreadId: null,
    rootNodeId: null,
    activeAttemptId: null,
    startedAt: null,
    completedAt: null,
    checkpointId: null,
    contextHandoffId: null,
    requestedAt: "2026-12-10T00:00:00.000Z",
  } as unknown as OrchestrationV2Run;
}

const event = (sequence: number, type: string, payload: unknown): StreamItem =>
  ({ kind: "event", sequence, event: { type, payload } }) as unknown as StreamItem;

const snapshot = (turnItems: readonly OrchestrationV2TurnItem[] = []): StreamItem =>
  ({
    kind: "snapshot",
    snapshotSequence: 1,
    projection: {
      thread: {
        modelSelection: { instanceId: "codex", model: "gpt-test" },
        runtimeMode: "full-access",
        advisor: { mode: "auto" },
      },
      turnItems,
      visibleTurnItems: [],
      runs: [],
      runtimeRequests: [],
    },
  }) as unknown as StreamItem;

function makeApp(options?: { readonly verbose?: boolean }) {
  const terminal = new FakeTerminal();
  const scheduler = new FakeScheduler();
  const session = new FakeSession();
  const app = createMaestroApp({
    session,
    terminal,
    options: {
      style: makeStyle(false),
      verbose: options?.verbose ?? false,
      serverConfig: fakeConfig,
      now: () => scheduler.now,
      scheduler,
    },
  });
  app.start();
  app.handleStreamItem(snapshot());
  scheduler.tick(40);
  return { app, terminal, scheduler, session };
}

describe("interactive submit and streaming", () => {
  it("sends the typed message and commits it once", async () => {
    const { app, terminal, session } = makeApp();
    await app.drain();
    terminal.emit("hello maestro\r");
    await app.drain();
    expect(session.sent).toEqual([{ text: "hello maestro" }]);
    expect(terminal.plain).toContain("❯ hello maestro");
    expect(app.editor.text).toBe("");
  });

  it("commits streaming assistant blocks once, never twice", async () => {
    const { app, terminal, scheduler } = makeApp();
    await app.drain();
    const assistant = (text: string, streaming: boolean): OrchestrationV2TurnItem =>
      turnItem({
        id: "item-a",
        type: "assistant_message",
        text,
        streaming,
        runId: RunId.make("run-1"),
        messageId: "msg-a",
        status: "running",
      });
    app.handleStreamItem(event(2, "run.updated", runItem("running")));
    app.handleStreamItem(event(3, "turn-item.updated", assistant("one\n\ntw", true)));
    scheduler.tick(40);
    app.handleStreamItem(event(4, "turn-item.updated", assistant("one\n\ntwo\n\nthree", true)));
    scheduler.tick(40);
    app.handleStreamItem(event(5, "turn-item.updated", assistant("one\n\ntwo\n\nthree", false)));
    scheduler.tick(40);
    // A repeated final update must not print the entry again.
    app.handleStreamItem(event(6, "turn-item.updated", assistant("one\n\ntwo\n\nthree", false)));
    scheduler.tick(40);
    const committedOnes = terminal.plain
      .split("\n")
      .filter((line) => line.includes("⏺ one")).length;
    expect(committedOnes).toBe(1);
    expect(terminal.plain).toContain("three");
  });

  it("keeps in-progress input when an external message arrives", async () => {
    const { app, terminal, scheduler } = makeApp();
    await app.drain();
    terminal.emit("draft");
    app.handleStreamItem(
      event(
        2,
        "turn-item.updated",
        turnItem({
          id: "item-ext",
          type: "user_message",
          text: "from desktop",
          messageId: "msg-ext",
        }),
      ),
    );
    scheduler.tick(40);
    expect(terminal.plain).toContain("from desktop");
    expect(app.editor.text).toBe("draft");
  });

  it("treats bracketed paste with newlines as input, not submits", async () => {
    const { app, terminal, session } = makeApp();
    await app.drain();
    terminal.emit("\x1b[200~line1\nline2\x1b[201~");
    expect(app.editor.text).toBe("line1\nline2");
    expect(session.sent).toEqual([]);
    terminal.emit("\r");
    await app.drain();
    expect(session.sent).toEqual([{ text: "line1\nline2" }]);
  });
});

describe("interactive keys", () => {
  it("Esc interrupts the active run", async () => {
    const { app, terminal, scheduler, session } = makeApp();
    await app.drain();
    app.handleStreamItem(event(2, "run.updated", runItem("running")));
    terminal.emit("\x1b");
    scheduler.tick(50);
    await app.drain();
    expect(session.interrupts).toEqual(["run-1"]);
  });

  it("Ctrl+C clears input first, then the second press exits", async () => {
    const { app, terminal, scheduler, session } = makeApp();
    await app.drain();
    terminal.emit("abc");
    terminal.emit("\x03");
    expect(app.editor.text).toBe("");
    expect(app.exited).toBe(false);
    terminal.emit("\x03");
    scheduler.tick(40);
    expect(terminal.plain).toContain("Press Ctrl+C again to exit");
    expect(app.exited).toBe(false);
    terminal.emit("\x03");
    expect(app.exited).toBe(true);
    await expect(app.done).resolves.toBe(0);
    expect(session.interrupts).toEqual([]);
  });

  it("restore emits bracketed-paste-off exactly once", async () => {
    const { app, terminal } = makeApp();
    await app.drain();
    app.restore();
    app.restore();
    expect(terminal.text.split("\x1b[?2004l").length - 1).toBe(1);
    expect(terminal.text.endsWith("\x1b[?2004l\x1b[?25h")).toBe(true);
  });

  it("redraws clipped after a resize", async () => {
    const { app, terminal, scheduler } = makeApp();
    await app.drain();
    terminal.columns = 24;
    terminal.rows = 8;
    terminal.resize();
    scheduler.tick(40);
    const lastLines = (terminal.writes.at(-1) ?? "").split("\r\n").map((line) => stripAnsi(line));
    for (const line of lastLines) expect(visibleWidth(line)).toBeLessThanOrEqual(24);
    expect(app.exited).toBe(false);
  });
});

describe("slash commands", () => {
  it("filters the dropdown, completes on Tab, and runs a partial name on Enter", async () => {
    const { app, terminal, scheduler } = makeApp();
    await app.drain();
    terminal.emit("/mo");
    scheduler.tick(40);
    expect(terminal.plain).toContain("/model");
    terminal.emit("\t");
    expect(app.editor.text).toBe("/model ");

    const partial = makeApp();
    await partial.app.drain();
    partial.terminal.emit("/mod");
    partial.scheduler.tick(40);
    partial.terminal.emit("\r");
    partial.scheduler.tick(40);
    await partial.app.drain();
    expect(partial.terminal.plain).toContain("Select a model");
    expect(partial.session.models).toEqual([]);
    expect(partial.app.editor.text).toBe("");
  });

  it("/model with a slug sets the model; /status and /help print; /exit exits", async () => {
    const { app, terminal, scheduler, session } = makeApp();
    await app.drain();
    terminal.emit("/model gpt-mini\r");
    await app.drain();
    expect(session.models).toEqual(["codex/gpt-mini"]);
    terminal.emit("/status\r");
    scheduler.tick(40);
    expect(terminal.plain).toContain("thread-1");
    terminal.emit("/help\r");
    scheduler.tick(40);
    expect(terminal.plain).toContain("Commands");
    terminal.emit("/exit\r");
    await expect(app.done).resolves.toBe(0);
  });

  it("/kcode:<slug> sends the invocation text like the web composer", async () => {
    const { app, terminal, session } = makeApp();
    await app.drain();
    terminal.emit("/kcode:morning please\r");
    await app.drain();
    expect(session.sent).toEqual([{ text: "/kcode:morning please" }]);
  });
});

describe("polish behaviours", () => {
  const lastFrameLines = (terminal: FakeTerminal): string[] =>
    stripAnsi(terminal.writes.at(-1) ?? "").split("\r\n");

  it("shows the advisor in the footer", async () => {
    const { app, terminal, scheduler } = makeApp();
    await app.drain();
    scheduler.tick(40);
    const footer = lastFrameLines(terminal).at(-1) ?? "";
    expect(footer).toContain("advisor auto");
  });

  it("renders the slash dropdown below the input box with aligned columns", async () => {
    const { app, terminal, scheduler } = makeApp();
    await app.drain();
    terminal.emit("/");
    scheduler.tick(40);
    const lines = lastFrameLines(terminal);
    const editorIndex = lines.findIndex((line) => line.includes("❯ /"));
    const modelLine = lines.find((line) => line.includes("/model"))!;
    const statusLine = lines.find((line) => line.includes("/status"))!;
    expect(lines.indexOf(modelLine)).toBeGreaterThan(editorIndex);
    expect(modelLine.indexOf("Show or set")).toBe(statusLine.indexOf("Show thread"));
    terminal.emit("k");
    scheduler.tick(40);
    const filtered = lastFrameLines(terminal);
    expect(filtered.join("\n")).toContain("/kcode:morning");
  });

  it("echoes slash commands with a blank line before the output block", async () => {
    const { app, terminal, scheduler } = makeApp();
    await app.drain();
    terminal.emit("hello maestro\r");
    await app.drain();
    terminal.emit("/status\r");
    scheduler.tick(40);
    const write = terminal.writes.find((candidate) => {
      const plain = stripAnsi(candidate);
      return plain.includes("❯ /status") && plain.includes("thread");
    })!;
    const lines = stripAnsi(write).split("\r\n");
    const echoIndex = lines.findIndex((line) => line.includes("❯ /status"));
    expect(echoIndex).toBeGreaterThan(0);
    expect((lines[echoIndex - 1] ?? "").trim()).toBe("");
    expect(lines.slice(echoIndex).join("\n")).toContain("127.0.0.1:3773");
  });

  it("/model preselects and marks the current model, and typing filters it", async () => {
    const { app, terminal, scheduler, session } = makeApp();
    await app.drain();
    terminal.emit("/model\r");
    scheduler.tick(40);
    let frame = lastFrameLines(terminal).join("\n");
    expect(frame).toContain("Select a model");
    expect(frame).toContain("GPT Test (current)");
    terminal.emit("mini");
    scheduler.tick(40);
    frame = lastFrameLines(terminal).join("\n");
    expect(frame).toContain("GPT Mini");
    expect(frame).not.toContain("Codex · GPT Test");
    terminal.emit("\r");
    await app.drain();
    expect(session.models).toEqual(["codex/gpt-mini"]);
  });

  it("/help lists commands in aligned columns with a keys section", async () => {
    const { app, terminal, scheduler } = makeApp();
    await app.drain();
    terminal.emit("/help\r");
    scheduler.tick(40);
    const lines = terminal.plain.split("\n");
    const modelLine = lines.find((line) => line.includes("/model"))!;
    const exitLine = lines.find((line) => line.includes("/exit"))!;
    expect(modelLine.indexOf("Show or set")).toBe(exitLine.indexOf("Exit the CLI"));
    expect(terminal.plain).toContain("Keys");
    expect(terminal.plain).toContain("shift+enter");
  });

  it("shows one interrupted line and never the requested line", async () => {
    const { app, terminal, scheduler } = makeApp();
    await app.drain();
    app.handleStreamItem(event(2, "run.created", runItem("running")));
    app.handleStreamItem(
      event(
        3,
        "turn-item.updated",
        turnItem({
          id: "item-int-req",
          type: "run_interrupt_request",
          message: "Stopped by user",
          runId: RunId.make("run-1"),
        }),
      ),
    );
    app.handleStreamItem(
      event(
        4,
        "turn-item.updated",
        turnItem({
          id: "item-int-res",
          type: "run_interrupt_result",
          message: "Stopped by user",
          runId: RunId.make("run-1"),
        }),
      ),
    );
    app.handleStreamItem(event(5, "run.updated", runItem("interrupted")));
    scheduler.tick(40);
    expect(terminal.plain).toContain("⎿ Interrupted by user");
    expect(terminal.plain).not.toContain("Interrupt requested");
  });

  it("fetches omitted verbose tool output lazily and renders it", async () => {
    const { app, terminal, scheduler, session } = makeApp({ verbose: true });
    await app.drain();
    session.turnItemToReturn = turnItem({
      id: "item-tool-omitted",
      type: "dynamic_tool",
      toolName: "kcode_thread_list",
      input: {},
      output: "fetched threads",
      runId: RunId.make("run-1"),
    });
    app.handleStreamItem(event(2, "run.created", runItem("running")));
    app.handleStreamItem(
      event(
        3,
        "turn-item.updated",
        turnItem({
          id: "item-tool-omitted",
          type: "dynamic_tool",
          toolName: "kcode_thread_list",
          input: {},
          outputOmitted: true,
          runId: RunId.make("run-1"),
        }),
      ),
    );
    await app.drain();
    scheduler.tick(40);
    expect(session.fetchedItems).toEqual(["item-tool-omitted"]);
    expect(terminal.plain).toContain("fetched threads");
    expect(terminal.plain).not.toContain("(output omitted)");
  });
});

describe("pending requests", () => {
  it("answers an approval with the selected decision", async () => {
    const { app, terminal, scheduler, session } = makeApp();
    await app.drain();
    app.handleStreamItem(
      event(
        2,
        "turn-item.updated",
        turnItem({
          id: "item-appr",
          type: "approval_request",
          requestId: "req-1",
          requestKind: "command",
          prompt: "Run ls?",
          status: "waiting",
        }),
      ),
    );
    app.handleStreamItem(
      event(3, "runtime-request.updated", { id: "req-1", kind: "command", status: "pending" }),
    );
    scheduler.tick(40);
    expect(terminal.plain).toContain("Run ls?");
    terminal.emit("\x1b[B"); // down
    terminal.emit("\r");
    await app.drain();
    expect(session.approvals).toEqual([{ requestId: "req-1", decision: "acceptForSession" }]);
  });

  it("answers user-input questions and dismisses on Esc", async () => {
    const questions = [
      {
        id: "q1",
        header: "Scope",
        question: "Which scope?",
        options: [
          { label: "Private", description: "Only this repo", value: "private" },
          { label: "Public", description: "Everyone", value: "public" },
        ],
      },
    ];
    const feed = (app: ReturnType<typeof makeApp>["app"]): void => {
      app.handleStreamItem(
        event(
          2,
          "turn-item.updated",
          turnItem({
            id: "item-ui",
            type: "user_input_request",
            requestId: "req-2",
            questions,
            status: "waiting",
          }),
        ),
      );
      app.handleStreamItem(
        event(3, "runtime-request.updated", { id: "req-2", kind: "user_input", status: "pending" }),
      );
    };
    const first = makeApp();
    await first.app.drain();
    feed(first.app);
    first.scheduler.tick(40);
    first.terminal.emit("\r");
    await first.app.drain();
    expect(first.session.answers).toEqual([{ requestId: "req-2", answers: { q1: "private" } }]);

    const second = makeApp();
    await second.app.drain();
    feed(second.app);
    second.scheduler.tick(40);
    second.terminal.emit("\x1b");
    second.scheduler.tick(50);
    await second.app.drain();
    expect(second.session.dismissals).toEqual(["req-2"]);
  });

  it("masks a secret and sends it only through answerSecret", async () => {
    const { app, terminal, scheduler, session } = makeApp();
    await app.drain();
    app.handleStreamItem(
      event(
        2,
        "turn-item.updated",
        turnItem({
          id: "item-secret",
          type: "secret_request",
          label: "API key",
          reason: "needed",
          secretStatus: "pending",
          status: "waiting",
        }),
      ),
    );
    scheduler.tick(40);
    terminal.emit("hunter2");
    scheduler.tick(40);
    expect(terminal.plain).not.toContain("hunter2");
    terminal.emit("\r");
    await app.drain();
    expect(session.secrets).toEqual([
      { turnItemId: "item-secret", answer: { type: "save", secret: "hunter2" } },
    ]);
    expect(terminal.plain).not.toContain("hunter2");
  });
});
