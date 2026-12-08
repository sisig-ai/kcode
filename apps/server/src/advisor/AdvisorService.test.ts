import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  RunId,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
  TextGenerationError,
  ThreadId,
  type OrchestrationV2ThreadShell,
} from "@kcode/contracts";
import type {
  AdviceGenerationInput,
  ProviderTextGeneration,
} from "@kcode/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "@effect/vitest";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import type { ProjectionTimelinePage } from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as Advisor from "./AdvisorService.ts";

const threadId = ThreadId.make("thread-advisor");
const codexInstanceId = ProviderInstanceId.make("codex");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const codexModel = { instanceId: codexInstanceId, model: "gpt-5.4" };

const fableProvider = {
  instanceId: claudeInstanceId,
  driver: "claudeAgent",
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  models: [{ slug: "claude-fable-5-2", name: "Fable 5.2" }],
} as unknown as ServerProvider;

const codexProvider = {
  instanceId: codexInstanceId,
  driver: "codex",
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated" },
  models: [
    { slug: "gpt-5.4", name: "GPT-5.4" },
    { slug: "gpt-5.5", name: "GPT-5.5" },
  ],
} as unknown as ServerProvider;

const shell = (
  overrides: Partial<
    Pick<OrchestrationV2ThreadShell, "activeRunId" | "advisor" | "modelSelection">
  > = {},
) =>
  ({
    id: threadId,
    projectId: "project",
    title: "Fix the parser",
    modelSelection: codexModel,
    advisor: undefined,
    activeRunId: null,
    worktreePath: "/work",
    ...overrides,
  }) as unknown as OrchestrationV2ThreadShell;

const settings = (
  overrides: Partial<ServerSettingsValue["advisor"]> = {},
): ServerSettingsValue => ({
  ...DEFAULT_SERVER_SETTINGS,
  advisor: { enabled: true, modelSelection: null, maxUses: 3, ...overrides },
});

const emptyPage: ProjectionTimelinePage = {
  items: [],
  totalItems: 0,
  hasMore: false,
  hasEarlier: false,
};

const makeLayer = (input: {
  readonly shell: () => OrchestrationV2ThreadShell;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettingsValue;
  readonly generateAdvice: ProviderTextGeneration["generateAdvice"];
}) =>
  Advisor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(input.shell()),
          getTimelinePage: (_threadId, options) =>
            Effect.succeed(
              options.afterPosition === undefined
                ? emptyPage
                : ({
                    ...emptyPage,
                    items: [
                      {
                        position: 0,
                        visibility: "local",
                        sourceThreadId: threadId,
                        sourceItemId: "item-0",
                        item: { type: "user_message", text: "Make the parser accept tabs." },
                      },
                    ],
                  } as unknown as ProjectionTimelinePage),
            ),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed(input.settings),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed(input.providers),
        }),
        Layer.mock(TextGeneration.TextGeneration)({ generateAdvice: input.generateAdvice }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () =>
            Effect.succeedSome({ workspaceRoot: "/work" } as unknown as ProjectStore.ProjectRow),
        }),
      ),
    ),
  );

const succeed =
  (advice: string): ProviderTextGeneration["generateAdvice"] =>
  () =>
    Effect.succeed({ advice });

describe("AdvisorService", () => {
  it.effect("auto mode consults Fable when it is available", () => {
    const calls: Array<AdviceGenerationInput> = [];
    return Effect.gen(function* () {
      const advisor = yield* Advisor.AdvisorService;
      const result = yield* advisor.consult(threadId, { question: "Is the lexer right?" });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      expect(result.advisor).toEqual({
        instanceId: claudeInstanceId,
        model: "claude-fable-5-2",
        displayName: "Fable 5.2",
      });
      expect(result.advice).toBe("Keep the lexer.");
      expect(result.usesRemaining).toBe(2);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.modelSelection).toEqual({
        instanceId: claudeInstanceId,
        model: "claude-fable-5-2",
      });
      // The advice call carries text only: no MCP servers and no tools.
      expect(Object.keys(calls[0] ?? {}).toSorted()).toEqual(["cwd", "modelSelection", "prompt"]);
      expect(calls[0]?.prompt).toContain("Make the parser accept tabs.");
    }).pipe(
      Effect.provide(
        makeLayer({
          shell: () => shell(),
          providers: [fableProvider],
          settings: settings(),
          generateAdvice: (input) =>
            Effect.sync(() => {
              calls.push(input);
            }).pipe(Effect.as({ advice: "Keep the lexer." })),
        }),
      ),
    );
  });

  it.effect("is unavailable without a usable advisor model and makes no call", () => {
    let calls = 0;
    return Effect.gen(function* () {
      const advisor = yield* Advisor.AdvisorService;
      const result = yield* advisor.consult(threadId, {});
      expect(result).toMatchObject({ status: "unavailable", reason: "unavailable" });
      expect(calls).toBe(0);
    }).pipe(
      Effect.provide(
        makeLayer({
          shell: () => shell(),
          providers: [],
          settings: settings(),
          generateAdvice: () =>
            Effect.sync(() => {
              calls += 1;
            }).pipe(Effect.as({ advice: "ignored" })),
        }),
      ),
    );
  });

  it.effect("refuses an advisor that is the thread's own model", () =>
    Effect.gen(function* () {
      const advisor = yield* Advisor.AdvisorService;
      const result = yield* advisor.consult(threadId, {});
      expect(result).toMatchObject({ status: "unavailable", reason: "same-model" });
    }).pipe(
      Effect.provide(
        makeLayer({
          shell: () =>
            shell({
              modelSelection: { instanceId: claudeInstanceId, model: "claude-fable-5-2" },
            }),
          providers: [fableProvider],
          settings: settings(),
          generateAdvice: succeed("ignored"),
        }),
      ),
    ),
  );

  it.effect("uses a custom selection", () =>
    Effect.gen(function* () {
      const advisor = yield* Advisor.AdvisorService;
      const result = yield* advisor.consult(threadId, {});
      expect(result).toMatchObject({
        status: "ok",
        advisor: { instanceId: codexInstanceId, model: "gpt-5.5", displayName: "GPT-5.5" },
      });
    }).pipe(
      Effect.provide(
        makeLayer({
          shell: () =>
            shell({
              advisor: {
                mode: "custom",
                modelSelection: { instanceId: codexInstanceId, model: "gpt-5.5" },
              },
            }),
          providers: [fableProvider, codexProvider],
          settings: settings(),
          generateAdvice: succeed("Use the visitor."),
        }),
      ),
    ),
  );

  it.effect("honors off", () =>
    Effect.gen(function* () {
      const advisor = yield* Advisor.AdvisorService;
      const result = yield* advisor.consult(threadId, {});
      expect(result).toMatchObject({ status: "unavailable", reason: "off" });
    }).pipe(
      Effect.provide(
        makeLayer({
          shell: () => shell({ advisor: { mode: "off" } }),
          providers: [fableProvider],
          settings: settings(),
          generateAdvice: succeed("ignored"),
        }),
      ),
    ),
  );

  it.effect("stops at max uses within one run and resets on the next run", () => {
    let activeRunId = RunId.make("run-1");
    return Effect.gen(function* () {
      const advisor = yield* Advisor.AdvisorService;
      expect((yield* advisor.consult(threadId, {})).status).toBe("ok");
      expect(yield* advisor.consult(threadId, {})).toEqual({
        status: "max_uses_exceeded",
        maxUses: 1,
        message: "Advisor max_uses (1) reached for this turn. Finish the task independently.",
      });
      activeRunId = RunId.make("run-2");
      expect((yield* advisor.consult(threadId, {})).status).toBe("ok");
    }).pipe(
      Effect.provide(
        makeLayer({
          shell: () => shell({ activeRunId }),
          providers: [fableProvider],
          settings: settings({ maxUses: 1 }),
          generateAdvice: succeed("Proceed."),
        }),
      ),
    );
  });

  it.effect("a failed generation does not consume a use", () => {
    let calls = 0;
    return Effect.gen(function* () {
      const advisor = yield* Advisor.AdvisorService;
      expect(yield* advisor.consult(threadId, {})).toMatchObject({
        status: "unavailable",
        message: "down",
      });
      expect(yield* advisor.consult(threadId, {})).toMatchObject({
        status: "unavailable",
        message: "down",
      });
      expect(calls).toBe(2);
    }).pipe(
      Effect.provide(
        makeLayer({
          shell: () => shell({ activeRunId: RunId.make("run-1") }),
          providers: [fableProvider],
          settings: settings({ maxUses: 1 }),
          generateAdvice: () =>
            Effect.sync(() => {
              calls += 1;
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new TextGenerationError({ operation: "generateAdvice", detail: "down" }),
                ),
              ),
            ),
        }),
      ),
    );
  });
});
