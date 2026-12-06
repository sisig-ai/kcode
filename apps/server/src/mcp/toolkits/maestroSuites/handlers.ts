import { MAESTRO_PROJECT_ID, OrchestratorMcpFailure, type Suite } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import * as SuiteService from "../../../suite/SuiteService.ts";
import * as ThreadAccess from "../../threadAccess.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { suiteFailure } from "../suite/access.ts";
import {
  MaestroSuitesToolkit,
  type SuiteCreateInput,
  type SuiteListInput,
  type SuiteReadInput,
  type SuiteSummary,
} from "./tools.ts";

// Suites belong to Maestro: a Suite agent has its own, and an ordinary thread has none to start.
const maestroThreadOnly = Effect.fnUntraced(function* () {
  const caller = yield* ThreadAccess.readCaller();
  if (caller.caller?.projectId !== MAESTRO_PROJECT_ID) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This tool is only available to Maestro, in the Maestro project.",
    });
  }
});

const summaryOf = (suite: Suite): SuiteSummary => ({
  suiteId: suite.id,
  title: suite.title,
  goal: suite.goal,
  archived: suite.archivedAt !== null,
  coordinatorThreadId: suite.coordinatorThreadId,
  threadCount: suite.members.length,
  artifactNames: suite.artifacts.map((artifact) => artifact.name),
});

export const layer = McpToolAccess.toLayer(MaestroSuitesToolkit, {
  kcode_suite_list: McpToolAccess.readsAsCaller((input: SuiteListInput) =>
    Effect.gen(function* () {
      yield* maestroThreadOnly();
      const suites = yield* SuiteService.SuiteService;
      const listed = yield* suites.list.pipe(Effect.mapError(suiteFailure));
      return {
        suites: listed
          .filter((suite) => input.includeArchived === true || suite.archivedAt === null)
          .map(summaryOf),
      };
    }),
  ),
  kcode_suite_create: McpToolAccess.actsAsCaller((input: SuiteCreateInput) =>
    Effect.gen(function* () {
      yield* maestroThreadOnly();
      const suites = yield* SuiteService.SuiteService;
      const created = yield* suites
        .create({
          title: input.title,
          ...(input.goal === undefined ? {} : { goal: input.goal }),
          ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
        })
        .pipe(Effect.mapError(suiteFailure));
      return summaryOf(created);
    }),
  ),
  kcode_suite_read: McpToolAccess.readsAsCaller((input: SuiteReadInput) =>
    Effect.gen(function* () {
      yield* maestroThreadOnly();
      const suites = yield* SuiteService.SuiteService;
      const suite = yield* suites.get(input.suiteId).pipe(Effect.mapError(suiteFailure));
      const artifact =
        input.artifact === undefined
          ? undefined
          : yield* suites
              .readArtifact({ suiteId: suite.id, name: input.artifact })
              .pipe(Effect.mapError(suiteFailure));
      return {
        suite: summaryOf(suite),
        members: [...suite.members],
        artifacts: [...suite.artifacts],
        memoryCount: suite.memoryCount,
        ...(artifact === undefined ? {} : { artifact }),
      };
    }),
  ),
});
