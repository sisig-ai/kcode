import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  McpCapabilityUnavailableError,
  PreviewAutomationUnavailableError,
  ProjectId,
  ProviderInstanceId,
  SuiteId,
  ThreadId,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "./McpInvocationContext.ts";

it.effect("reports other missing capabilities with the neutral error", () => {
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"]),
    issuedAt: 1,
  };

  return Effect.gen(function* () {
    const error = yield* McpInvocationContext.requireMcpCapability("pull-requests").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.flip,
    );

    expect(error).toBeInstanceOf(McpCapabilityUnavailableError);
    expect(error).toMatchObject({
      capability: "pull-requests",
      threadId: invocation.thread?.threadId,
    });

    const scope = yield* McpInvocationContext.requireMcpCapability("preview").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    );
    expect(scope).toBe(invocation);
  });
});

it.effect("refuses thread-owned capabilities to a caller signed in from outside a thread", () => {
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Claude Code", access: "auto" },
    capabilities: new Set(["preview", "orchestration"]),
    issuedAt: 1,
  };

  return Effect.gen(function* () {
    const error = yield* McpInvocationContext.requireThreadMcpCapability("preview").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.flip,
    );
    expect(error).toBeInstanceOf(PreviewAutomationUnavailableError);
    expect(error).toMatchObject({ capability: "preview", environmentId: "environment-1" });
    expect(error.threadId).toBeUndefined();
  });
});

it.effect("lists kcode_maestro_send for every thread but Maestro's own", () => {
  const scope = (
    overrides: Partial<McpInvocationContext.McpInvocationScope>,
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"]),
    issuedAt: 1,
    ...overrides,
  });
  const listed = (invocation: McpInvocationContext.McpInvocationScope) =>
    Effect.sync(() => McpInvocationContext.visibleToNonMaestroThreads()).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    );

  return Effect.gen(function* () {
    expect(yield* listed(scope({}))).toBe(true);
    expect(yield* listed(scope({ reportsToMaestro: true }))).toBe(true);
    expect(yield* listed(scope({ maestro: true }))).toBe(false);
    expect(yield* listed(scope({ thread: undefined }))).toBe(false);
  });
});

it("acts at an administrator's ceiling for a client approved above it", () => {
  const scope = (
    access: McpInvocationContext.McpClientCaller["access"],
    narrowedTo?: McpInvocationContext.ClientModes,
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Claude Code", access, narrowedTo },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  });
  const modes = (invocation: McpInvocationContext.McpInvocationScope, ceiling?: "auto") =>
    McpInvocationContext.clientModeCeiling(
      McpInvocationContext.withRuntimeModeCeiling(invocation, ceiling).client,
    );

  expect(modes(scope("full-access"), "auto")).toEqual({
    runtimeMode: "auto",
    interactionMode: "default",
  });
  // A narrower request and the approved mode still win below the ceiling.
  expect(
    modes(
      scope("full-access", { runtimeMode: "approval-required", interactionMode: "plan" }),
      "auto",
    ),
  ).toEqual({ runtimeMode: "approval-required", interactionMode: "plan" });
  expect(modes(scope("auto-accept-edits"), "auto").runtimeMode).toBe("auto-accept-edits");
  expect(modes(scope("full-access")).runtimeMode).toBe("full-access");
  // The scope says what the ceiling is, for a thread caller too.
  expect(
    McpInvocationContext.withRuntimeModeCeiling(scope("full-access"), "auto").runtimeModeCeiling,
  ).toBe("auto");
  expect(
    McpInvocationContext.withRuntimeModeCeiling(
      { ...scope("full-access"), client: undefined },
      "auto",
    ).runtimeModeCeiling,
  ).toBe("auto");
});

const suiteThread: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "thread:suite",
  thread: {
    threadId: ThreadId.make("thread:suite"),
    providerSessionId: "provider-session-suite",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  suite: { suiteId: SuiteId.make("suite:release"), agent: true, title: "Release" },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};
const plainThread: McpInvocationContext.McpInvocationScope = {
  environmentId: suiteThread.environmentId,
  requestNamespace: "thread:plain",
  thread: { ...suiteThread.thread!, threadId: ThreadId.make("thread:plain") },
  client: undefined,
  capabilities: suiteThread.capabilities,
  issuedAt: 1,
};
const externalClient = (
  authority?: "delegated" | "unattended",
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "client:outside",
  thread: undefined,
  client: {
    sessionId: "client:outside",
    label: "Grok Bot",
    access: "full-access",
    ...(authority === undefined ? {} : { authority }),
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});
const linkedClient: McpInvocationContext.McpInvocationScope = {
  ...externalClient(),
  client: {
    sessionId: "client:link",
    label: "Other KCode",
    access: "full-access",
    linked: true,
  },
};

const enabled = (
  predicate: () => boolean,
  invocation: McpInvocationContext.McpInvocationScope,
): Effect.Effect<boolean> =>
  Effect.sync(predicate).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
  );

it.effect(
  "lists Suite and Maestro tools for Suite threads, Maestro, and outside control clients",
  () =>
    Effect.gen(function* () {
      expect(
        yield* enabled(McpInvocationContext.visibleToSuiteThreadsOrExternal, suiteThread),
      ).toBe(true);
      expect(
        yield* enabled(McpInvocationContext.visibleToSuiteThreadsOrExternal, externalClient()),
      ).toBe(true);
      expect(
        yield* enabled(McpInvocationContext.visibleToSuiteThreadsOrExternal, plainThread),
      ).toBe(false);
      expect(
        yield* enabled(McpInvocationContext.visibleToSuiteThreadsOrExternal, linkedClient),
      ).toBe(false);

      expect(
        yield* enabled(McpInvocationContext.visibleToSuiteThreadsExternalOrMaestro, suiteThread),
      ).toBe(true);
      expect(
        yield* enabled(McpInvocationContext.visibleToSuiteThreadsExternalOrMaestro, {
          ...plainThread,
          maestro: true,
        }),
      ).toBe(true);
      expect(
        yield* enabled(
          McpInvocationContext.visibleToSuiteThreadsExternalOrMaestro,
          externalClient(),
        ),
      ).toBe(true);
      expect(
        yield* enabled(McpInvocationContext.visibleToSuiteThreadsExternalOrMaestro, plainThread),
      ).toBe(false);
      expect(
        yield* enabled(McpInvocationContext.visibleToSuiteThreadsExternalOrMaestro, linkedClient),
      ).toBe(false);

      expect(yield* enabled(McpInvocationContext.visibleToSuiteAgentOrExternal, suiteThread)).toBe(
        true,
      );
      expect(
        yield* enabled(McpInvocationContext.visibleToSuiteAgentOrExternal, {
          ...suiteThread,
          suite: { ...suiteThread.suite!, agent: false },
        }),
      ).toBe(false);
      expect(
        yield* enabled(McpInvocationContext.visibleToSuiteAgentOrExternal, externalClient()),
      ).toBe(true);
      expect(yield* enabled(McpInvocationContext.visibleToSuiteAgentOrExternal, linkedClient)).toBe(
        false,
      );

      expect(
        yield* enabled(McpInvocationContext.visibleToMaestroOrExternal, {
          ...plainThread,
          maestro: true,
        }),
      ).toBe(true);
      expect(yield* enabled(McpInvocationContext.visibleToMaestroOrExternal, plainThread)).toBe(
        false,
      );
      expect(
        yield* enabled(McpInvocationContext.visibleToMaestroOrExternal, externalClient()),
      ).toBe(true);
      expect(yield* enabled(McpInvocationContext.visibleToMaestroOrExternal, linkedClient)).toBe(
        false,
      );
    }),
);

it.effect(
  "lists project tools for project threads and for Maestro while project knowledge is on",
  () =>
    Effect.gen(function* () {
      const projectThread: McpInvocationContext.McpInvocationScope = {
        ...plainThread,
        project: { projectId: ProjectId.make("project-1"), title: "Project" },
      };
      const maestro = (
        projectKnowledgeEnabled: boolean,
      ): McpInvocationContext.McpInvocationScope => ({
        ...plainThread,
        maestro: true,
        projectKnowledgeEnabled,
      });
      const predicate = McpInvocationContext.visibleToProjectThreadsOrMaestro;
      expect(yield* enabled(predicate, projectThread)).toBe(true);
      expect(yield* enabled(predicate, plainThread)).toBe(false);
      expect(yield* enabled(predicate, suiteThread)).toBe(false);
      expect(yield* enabled(predicate, externalClient())).toBe(false);
      expect(yield* enabled(predicate, linkedClient)).toBe(false);
      expect(yield* enabled(predicate, maestro(true))).toBe(true);
      expect(yield* enabled(predicate, maestro(false))).toBe(false);
      expect(yield* enabled(predicate, { ...maestro(true), thread: undefined })).toBe(false);
    }),
);

it("frames an outside client's message with its label and authority", () => {
  expect(McpInvocationContext.outsideSenderOf(externalClient("delegated"))).toEqual({
    label: "Grok Bot",
    authority: "delegated",
  });
  expect(McpInvocationContext.outsideSenderOf(externalClient())).toEqual({
    label: "Grok Bot",
    authority: "unattended",
  });
  expect(McpInvocationContext.outsideSenderOf(suiteThread)).toBeUndefined();
  expect(McpInvocationContext.outsideSenderOf(linkedClient)).toBeUndefined();
});
