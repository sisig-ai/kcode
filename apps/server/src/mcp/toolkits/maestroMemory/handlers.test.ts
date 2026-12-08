import {
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  MAESTRO_THREAD_TITLE,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import type * as Schema from "effect/Schema";

import * as ServerConfig from "../../../config.ts";
import * as MaestroMemory from "../../../maestro/MaestroMemory.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as MaestroMemoryHandlers from "./handlers.ts";
import { MaestroMemoryToolkit } from "./tools.ts";

const callerThreadId = ThreadId.make("thread:maestro-memory-caller");
const providerInstanceId = ProviderInstanceId.make("codex");

const scope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: `thread:${callerThreadId}`,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 0,
  thread: {
    threadId: callerThreadId,
    providerSessionId: "provider-session",
    providerInstanceId,
  },
  client: undefined,
} as const;

const externalScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "client:outside",
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 0,
  thread: undefined,
  client: {
    sessionId: "client:outside",
    label: "Grok Bot",
    access: "full-access",
    apiTokenId: "token-1",
    authority: "delegated",
  },
} as const;

const threadShell = (projectId: ProjectId) =>
  ({
    id: callerThreadId,
    projectId,
    title: MAESTRO_THREAD_TITLE,
    runtimeMode: "approval-required",
    interactionMode: "default",
    archivedAt: null,
    deletedAt: null,
    providerInstanceId,
    activeRunId: RunId.make("run:maestro-memory"),
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }) as never;

const makeHarness = (
  projectId: ProjectId,
  callerScope: McpInvocationContext.McpInvocationScope = scope,
) => {
  const dependencies = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "kcode-maestro-memory-mcp-test-" }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, callerScope),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: () => Effect.succeed(threadShell(projectId)),
    }),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const services = MaestroMemory.layer.pipe(Layer.provideMerge(dependencies));
  const toolkit = MaestroMemoryToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(MaestroMemoryHandlers.layer).pipe(Layer.provide(services)),
    ),
  );
  return {
    dependencies: services,
    call: <Name extends keyof typeof MaestroMemoryToolkit.tools>(name: Name, params: Schema.Json) =>
      toolkit.pipe(
        Effect.flatMap((built) =>
          built.handle(name, params).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((chunks) => chunks.at(-1)?.result),
            Effect.provide(services),
          ),
        ),
      ),
  };
};

it.effect("saves, reads back, and forgets a fact in a Maestro thread", () => {
  const harness = makeHarness(MAESTRO_PROJECT_ID);
  return Effect.gen(function* () {
    expect(
      yield* harness.call("maestro_memory_write", {
        key: "pref-default-model",
        text: "Use Sonnet for small fixes.",
        kind: "preference",
      }),
    ).toMatchObject({ entry: { key: "pref-default-model" }, total: 1 });

    expect(yield* harness.call("maestro_memory_read", {})).toMatchObject({
      entries: [{ key: "pref-default-model", kind: "preference" }],
      total: 1,
    });

    expect(yield* harness.call("maestro_memory_forget", { key: "pref-default-model" })).toEqual({
      removed: true,
      total: 0,
    });
  }).pipe(Effect.provide(harness.dependencies));
});

it.effect("reads a brief by default and pages through every entry with all", () => {
  const harness = makeHarness(MAESTRO_PROJECT_ID);
  return Effect.gen(function* () {
    for (let index = 0; index < 12; index += 1) {
      yield* harness.call("maestro_memory_write", {
        key: `status-${index}`,
        text: `${"Long status line. ".repeat(33)}${index}`,
        kind: "thread",
      });
    }
    yield* harness.call("maestro_memory_write", {
      key: "pref-reviews",
      text: "Always ask before merging.",
      kind: "preference",
    });

    const brief = yield* harness.call("maestro_memory_read", {});
    expect(brief).toMatchObject({ total: 13 });
    expect(
      (brief as { readonly entries: ReadonlyArray<{ readonly key: string }> }).entries[0]?.key,
    ).toBe("pref-reviews");
    const omitted = (brief as { readonly omitted: number }).omitted;
    expect(omitted).toBeGreaterThan(0);
    expect((brief as { readonly entries: ReadonlyArray<unknown> }).entries).toHaveLength(
      13 - omitted,
    );
    expect((brief as { readonly note: string }).note).toContain("all: true");

    const page = yield* harness.call("maestro_memory_read", { all: true, offset: 0, limit: 200 });
    expect((page as { readonly entries: ReadonlyArray<unknown> }).entries).toHaveLength(13);
  }).pipe(Effect.provide(harness.dependencies));
});

it.effect("refuses every memory tool outside the Maestro project", () => {
  const harness = makeHarness(ProjectId.make("some-project"));
  return Effect.gen(function* () {
    for (const [name, params] of [
      ["maestro_memory_read", {}],
      ["maestro_memory_write", { key: "fact-one", text: "One." }],
      ["maestro_memory_forget", { key: "fact-one" }],
    ] as const) {
      expect(yield* harness.call(name, params)).toMatchObject({
        code: "capability_denied",
        message: "This tool is only available to Maestro, in the Maestro project.",
      });
    }
  }).pipe(Effect.provide(harness.dependencies));
});

it.effect("lets an outside control client read and write Maestro's memory", () => {
  const harness = makeHarness(MAESTRO_PROJECT_ID, externalScope);
  return Effect.gen(function* () {
    expect(
      yield* harness.call("maestro_memory_write", {
        key: "pref-default-model",
        text: "Use Sonnet for small fixes.",
        kind: "preference",
      }),
    ).toMatchObject({ entry: { key: "pref-default-model" }, total: 1 });

    expect(yield* harness.call("maestro_memory_read", {})).toMatchObject({
      entries: [{ key: "pref-default-model", kind: "preference" }],
      total: 1,
    });

    // Forgetting stays a thread action: an outside client reads and saves.
    expect(
      yield* harness.call("maestro_memory_forget", { key: "pref-default-model" }),
    ).toMatchObject({ code: "thread_credential_required" });
  }).pipe(Effect.provide(harness.dependencies));
});
