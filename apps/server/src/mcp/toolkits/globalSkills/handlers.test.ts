import { runMigrations } from "../../../persistence/Migrations.ts";
import {
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  ProjectId,
  ProviderInstanceId,
  SuiteId,
  ThreadId,
} from "@kcode/contracts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as GlobalSkillService from "../../../globalSkills/GlobalSkillService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { expandSkill } from "./handlers.ts";
import * as GlobalSkillsHandlers from "./handlers.ts";
import { GlobalSkillsToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:global-skills");
const callerThreadId = ThreadId.make("thread:global-skills-caller");
const otherProjectId = ProjectId.make("project:global-skills");

const threadCaller: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: `thread:${callerThreadId}`,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  thread: {
    threadId: callerThreadId,
    providerSessionId: "provider-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
};

const linkedClientCaller: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "client:global-skills",
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  thread: undefined,
  client: { sessionId: "session", label: "Other machine", access: "full-access", linked: true },
};

const machineLayer = GlobalSkillService.layer.pipe(
  Layer.provide(
    Layer.provideMerge(
      Layer.effectDiscard(runMigrations()),
      NodeSqliteClient.layer({ filename: ":memory:" }),
    ),
  ),
  Layer.provide(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
  ),
);

const threadsLayer = (projectId: ProjectId) =>
  Layer.mock(ThreadManagement.ThreadManagementService)({
    getThreadShell: (threadId) => Effect.succeed({ ...liveThreadShell(threadId), projectId }),
  });

const makeHarness = (
  callerScope: McpInvocationContext.McpInvocationScope,
  projectId: ProjectId = otherProjectId,
) =>
  Effect.gen(function* () {
    const services = Layer.mergeAll(
      machineLayer,
      Layer.succeed(McpInvocationContext.McpInvocationContext, callerScope),
      threadsLayer(projectId),
    );
    const context = yield* Layer.build(
      McpToolAccess.HandlersLayer.layer(GlobalSkillsHandlers.layer).pipe(
        Layer.provideMerge(services),
      ),
    );
    const toolkit = yield* GlobalSkillsToolkit.pipe(Effect.provideContext(context));
    return {
      call: <Name extends keyof typeof GlobalSkillsToolkit.tools>(
        name: Name,
        params: Schema.Json,
      ) =>
        toolkit.handle(name, params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((chunks) => chunks.at(-1)?.result),
          Effect.provideContext(context),
        ),
    };
  });

const skill = {
  slug: "deploy-check",
  name: "Deploy check",
  description: "Checks before deploying.",
  content: "# Steps\n1. Run $ARGUMENTS, then deploy.",
};

it.effect("lists skills without content and hides disabled ones unless asked", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(threadCaller);
    yield* harness.call("kcode_skill_create", { ...skill, enabled: true });
    yield* harness.call("kcode_skill_create", {
      ...skill,
      slug: "old-check",
      name: "Old check",
      enabled: false,
    });

    const listed = yield* harness.call("kcode_skill_list", {});
    expect(listed).toEqual({
      skills: [
        {
          slug: "deploy-check",
          name: "Deploy check",
          description: "Checks before deploying.",
          enabled: true,
          revision: 1,
          updatedAt: expect.any(String),
        },
      ],
    });
    expect(listed).not.toHaveProperty("skills.0.content");

    const all = yield* harness.call("kcode_skill_list", { includeDisabled: true });
    expect(all).toMatchObject({
      skills: [{ slug: "deploy-check" }, { slug: "old-check", enabled: false }],
    });
  }).pipe(Effect.scoped),
);

it.effect("filters the list by a case-insensitive query", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(threadCaller);
    yield* harness.call("kcode_skill_create", skill);
    yield* harness.call("kcode_skill_create", {
      ...skill,
      slug: "release-notes",
      name: "Release notes",
      description: "Write them.",
    });

    expect(yield* harness.call("kcode_skill_list", { query: "RELEASE" })).toMatchObject({
      skills: [{ slug: "release-notes" }],
    });
    expect(yield* harness.call("kcode_skill_list", { query: "before deploying" })).toMatchObject({
      skills: [{ slug: "deploy-check" }],
    });
  }).pipe(Effect.scoped),
);

it.effect("reads a skill's content in full", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(threadCaller);
    yield* harness.call("kcode_skill_create", skill);
    expect(yield* harness.call("kcode_skill_get", { slug: "deploy-check" })).toMatchObject({
      ...skill,
      enabled: true,
      revision: 1,
      useCount: 0,
      lastUsedAt: null,
      createdByThreadId: callerThreadId,
    });
  }).pipe(Effect.scoped),
);

it.effect("refuses an update whose expected revision is stale, with a readable message", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(threadCaller);
    yield* harness.call("kcode_skill_create", skill);
    yield* harness.call("kcode_skill_update", { slug: "deploy-check", name: "Second" });

    expect(
      yield* harness.call("kcode_skill_update", {
        slug: "deploy-check",
        name: "Third",
        expectedRevision: 1,
      }),
    ).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("now revision 2"),
    });
  }).pipe(Effect.scoped),
);

it.effect("deletes a skill, after which reading it says it is not found", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(threadCaller);
    yield* harness.call("kcode_skill_create", skill);
    expect(yield* harness.call("kcode_skill_delete", { slug: "deploy-check" })).toEqual({
      slug: "deploy-check",
      deleted: true,
    });
    expect(yield* harness.call("kcode_skill_get", { slug: "deploy-check" })).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("not found"),
    });
  }).pipe(Effect.scoped),
);

it.effect("runs a skill, counts the use, and fills in every $ARGUMENTS", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(threadCaller);
    yield* harness.call("kcode_skill_create", skill);

    const ran = yield* harness.call("kcode_skill_execute", {
      slug: "deploy-check",
      input: "npm test",
    });
    expect(ran).toEqual({
      slug: "deploy-check",
      name: "Deploy check",
      revision: 1,
      instructions: "# Steps\n1. Run npm test, then deploy.",
      next: expect.stringContaining("Follow these instructions now"),
    });

    expect(yield* harness.call("kcode_skill_get", { slug: "deploy-check" })).toMatchObject({
      useCount: 1,
      lastUsedAt: expect.any(String),
    });
  }).pipe(Effect.scoped),
);

it.effect("returns the input separately when a skill has no placeholder", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(threadCaller);
    yield* harness.call("kcode_skill_create", { ...skill, content: "Say hi to the user." });
    expect(
      yield* harness.call("kcode_skill_execute", { slug: "deploy-check", input: "Kix" }),
    ).toMatchObject({ instructions: "Say hi to the user.", input: "Kix" });
  }).pipe(Effect.scoped),
);

it.effect("refuses to run a disabled skill", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(threadCaller);
    yield* harness.call("kcode_skill_create", { ...skill, enabled: false });
    expect(yield* harness.call("kcode_skill_execute", { slug: "deploy-check" })).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("is disabled"),
    });
  }).pipe(Effect.scoped),
);

it.effect("a Suite agent, a Maestro thread, and a linked client can list and run skills", () =>
  Effect.gen(function* () {
    const suiteAgent = yield* makeHarness({
      ...threadCaller,
      suite: { suiteId: SuiteId.make("suite:release"), agent: true, title: "Release" },
    });
    const maestro = yield* makeHarness({ ...threadCaller, maestro: true }, MAESTRO_PROJECT_ID);
    const linked = yield* makeHarness(linkedClientCaller);

    for (const harness of [suiteAgent, maestro, linked]) {
      yield* harness.call("kcode_skill_create", skill);
      expect(yield* harness.call("kcode_skill_list", {})).toMatchObject({
        skills: [{ slug: "deploy-check" }],
      });
      expect(yield* harness.call("kcode_skill_execute", { slug: "deploy-check" })).toMatchObject({
        slug: "deploy-check",
      });
    }
  }).pipe(Effect.scoped),
);

it.effect("a linked client can create a skill, with no thread to record", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness(linkedClientCaller);
    expect(yield* harness.call("kcode_skill_create", skill)).toMatchObject({
      skill: { slug: "deploy-check", createdByThreadId: null },
    });
  }).pipe(Effect.scoped),
);

it("expandSkill fills every $ARGUMENTS, or returns the input separately", () => {
  expect(expandSkill("Run $ARGUMENTS now and $ARGUMENTS again", "npm test")).toEqual({
    instructions: "Run npm test now and npm test again",
    input: undefined,
  });
  expect(expandSkill("Say hi.", "Kix")).toEqual({ instructions: "Say hi.", input: "Kix" });
  expect(expandSkill("Run $ARGUMENTS", undefined)).toEqual({
    instructions: "Run ",
    input: undefined,
  });
});
