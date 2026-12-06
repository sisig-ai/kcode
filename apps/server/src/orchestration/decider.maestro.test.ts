import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  MAESTRO_PROJECT_ID,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationCommand,
} from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { decideOrchestrationCommand } from "./decider.ts";
import { createEmptyReadModel, projectEvent } from "./projector.ts";

const now = "2026-01-01T00:00:00.000Z";
const asCommandId = (value: string): CommandId => CommandId.make(value);
const asEventId = (value: string): EventId => EventId.make(value);
const asProjectId = (value: string): ProjectId => ProjectId.make(value);
const asThreadId = (value: string): ThreadId => ThreadId.make(value);

const NORMAL_PROJECT_ID = asProjectId("project-normal");

const seedProject = (
  base: Awaited<ReturnType<typeof createEmptyReadModel>>,
  input: { sequence: number; projectId: ProjectId; title: string; workspaceRoot: string },
) =>
  projectEvent(base, {
    sequence: input.sequence,
    eventId: asEventId(`evt-project-create-${input.projectId}`),
    aggregateKind: "project",
    aggregateId: input.projectId,
    type: "project.created",
    occurredAt: now,
    commandId: asCommandId(`cmd-project-create-${input.projectId}`),
    causationEventId: null,
    correlationId: asCommandId(`cmd-project-create-${input.projectId}`),
    metadata: {},
    payload: {
      projectId: input.projectId,
      title: input.title,
      workspaceRoot: input.workspaceRoot,
      defaultModelSelection: null,
      scripts: [],
      createdAt: now,
      updatedAt: now,
    },
  });

const seedThread = (
  base: Awaited<ReturnType<typeof createEmptyReadModel>>,
  input: { sequence: number; threadId: ThreadId; projectId: ProjectId; title: string },
) =>
  projectEvent(base, {
    sequence: input.sequence,
    eventId: asEventId(`evt-thread-create-${input.threadId}`),
    aggregateKind: "thread",
    aggregateId: input.threadId,
    type: "thread.created",
    occurredAt: now,
    commandId: asCommandId(`cmd-thread-create-${input.threadId}`),
    causationEventId: null,
    correlationId: asCommandId(`cmd-thread-create-${input.threadId}`),
    metadata: {},
    payload: {
      threadId: input.threadId,
      projectId: input.projectId,
      title: input.title,
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5-codex",
      },
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "approval-required",
      branch: null,
      worktreePath: null,
      createdAt: now,
      updatedAt: now,
    },
  });

const asEvents = <A>(result: A | ReadonlyArray<A>): ReadonlyArray<A> =>
  Array.isArray(result) ? (result as ReadonlyArray<A>) : [result as A];

const seedReadModel = Effect.gen(function* () {
  let readModel = createEmptyReadModel(now);
  readModel = yield* seedProject(readModel, {
    sequence: 1,
    projectId: MAESTRO_PROJECT_ID,
    title: "Maestro",
    workspaceRoot: "/tmp/maestro",
  });
  readModel = yield* seedThread(readModel, {
    sequence: 2,
    threadId: asThreadId("maestro-thread-1"),
    projectId: MAESTRO_PROJECT_ID,
    title: "Maestro",
  });
  readModel = yield* seedProject(readModel, {
    sequence: 3,
    projectId: NORMAL_PROJECT_ID,
    title: "Normal project",
    workspaceRoot: "/tmp/normal",
  });
  return yield* seedThread(readModel, {
    sequence: 4,
    threadId: asThreadId("thread-normal-1"),
    projectId: NORMAL_PROJECT_ID,
    title: "Normal thread",
  });
});

it.layer(NodeServices.layer)("decider maestro guards", (it) => {
  it.effect("rejects deleting the Maestro project, even with force", () =>
    Effect.gen(function* () {
      const readModel = yield* seedReadModel;
      const command: OrchestrationCommand = {
        type: "project.delete",
        commandId: asCommandId("cmd-maestro-project-delete"),
        projectId: MAESTRO_PROJECT_ID,
        force: true,
      };
      const error = yield* Effect.flip(decideOrchestrationCommand({ command, readModel }));
      expect(error.message).toContain("The Maestro project cannot be deleted.");
    }),
  );

  it.effect("rejects deleting a thread in the Maestro project", () =>
    Effect.gen(function* () {
      const readModel = yield* seedReadModel;
      const error = yield* Effect.flip(
        decideOrchestrationCommand({
          command: {
            type: "thread.delete",
            commandId: asCommandId("cmd-maestro-thread-delete"),
            threadId: asThreadId("maestro-thread-1"),
          },
          readModel,
        }),
      );
      expect(error.message).toContain("Threads in the Maestro project cannot be deleted.");
    }),
  );

  it.effect("allows archiving a thread in the Maestro project", () =>
    Effect.gen(function* () {
      const readModel = yield* seedReadModel;
      const event = yield* decideOrchestrationCommand({
        command: {
          type: "thread.archive",
          commandId: asCommandId("cmd-maestro-thread-archive"),
          threadId: asThreadId("maestro-thread-1"),
        },
        readModel,
      });
      expect(asEvents(event).map((entry) => entry.type)).toEqual(["thread.archived"]);
    }),
  );

  it.effect("rejects changing the Maestro project's title or workspace root", () =>
    Effect.gen(function* () {
      const readModel = yield* seedReadModel;
      const titleError = yield* Effect.flip(
        decideOrchestrationCommand({
          command: {
            type: "project.meta.update",
            commandId: asCommandId("cmd-maestro-title"),
            projectId: MAESTRO_PROJECT_ID,
            title: "Not Maestro",
          },
          readModel,
        }),
      );
      expect(titleError.message).toContain(
        "The Maestro project's title and workspace root are reserved",
      );

      const workspaceError = yield* Effect.flip(
        decideOrchestrationCommand({
          command: {
            type: "project.meta.update",
            commandId: asCommandId("cmd-maestro-workspace"),
            projectId: MAESTRO_PROJECT_ID,
            workspaceRoot: "/tmp/elsewhere",
          },
          readModel,
        }),
      );
      expect(workspaceError.message).toContain(
        "The Maestro project's title and workspace root are reserved",
      );
    }),
  );

  it.effect("still allows other Maestro project metadata changes", () =>
    Effect.gen(function* () {
      const readModel = yield* seedReadModel;
      const event = yield* decideOrchestrationCommand({
        command: {
          type: "project.meta.update",
          commandId: asCommandId("cmd-maestro-auto-pull"),
          projectId: MAESTRO_PROJECT_ID,
          autoPull: true,
        },
        readModel,
      });
      expect(asEvents(event).map((entry) => entry.type)).toEqual(["project.meta-updated"]);
    }),
  );

  it.effect("leaves ordinary projects and threads unaffected", () =>
    Effect.gen(function* () {
      const readModel = yield* seedReadModel;

      const threadDelete = yield* decideOrchestrationCommand({
        command: {
          type: "thread.delete",
          commandId: asCommandId("cmd-normal-thread-delete"),
          threadId: asThreadId("thread-normal-1"),
        },
        readModel,
      });
      expect(asEvents(threadDelete).map((entry) => entry.type)).toEqual(["thread.deleted"]);

      const projectDelete = yield* decideOrchestrationCommand({
        command: {
          type: "project.delete",
          commandId: asCommandId("cmd-normal-project-delete"),
          projectId: NORMAL_PROJECT_ID,
          force: true,
        },
        readModel,
      });
      expect(asEvents(projectDelete).map((entry) => entry.type)).toEqual([
        "thread.deleted",
        "project.deleted",
      ]);
    }),
  );
});
