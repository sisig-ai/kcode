import * as Effect from "effect/Effect";

import type { SuiteArtifact } from "@kcode/contracts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import { recall } from "../../../suite/recall.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { suiteAgentOnly, suiteAgentOrExternal, suiteFailure } from "../suite/access.ts";
import {
  SuiteCommitmentsToolkit,
  type SuiteCommitmentCloseInput,
  type SuiteCommitmentListInput,
  type SuiteCommitmentOpenInput,
  type SuiteCommitmentUpdateInput,
  type SuiteRecallInput,
} from "./tools.ts";

/** A Suite agent is never handed more artifacts than it can read in one recall. */
const RECALL_ARTIFACT_LIMIT = 100;

export const layer = McpToolAccess.toLayer(SuiteCommitmentsToolkit, {
  suite_commitment_open: McpToolAccess.actsAsCallerOrExternal((input: SuiteCommitmentOpenInput) =>
    Effect.gen(function* () {
      const suite = yield* suiteAgentOrExternal(input.suite);
      const suites = yield* SuiteService.SuiteService;
      const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
      // A thread without an environment is one on this machine.
      const thread =
        input.threadId === undefined
          ? undefined
          : {
              environmentId: input.environmentId ?? (yield* environment.getEnvironmentId),
              threadId: input.threadId,
            };
      return yield* suites
        .openCommitment({
          suiteId: suite.id,
          outcome: input.outcome,
          doneWhen: input.doneWhen,
          owner: input.owner ?? "coordinator",
          source: "agent",
          ...(thread === undefined ? {} : { thread }),
          ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }),
          ...(input.retryAt === undefined ? {} : { retryAt: input.retryAt }),
          ...(input.reliesOn === undefined ? {} : { reliesOn: input.reliesOn }),
        })
        .pipe(Effect.mapError(suiteFailure));
    }),
  ),
  suite_commitment_update: McpToolAccess.actsAsCallerOrExternal(
    (input: SuiteCommitmentUpdateInput) =>
      Effect.gen(function* () {
        const suite = yield* suiteAgentOrExternal(input.suite);
        const suites = yield* SuiteService.SuiteService;
        return yield* suites
          .updateCommitment({
            suiteId: suite.id,
            commitmentId: input.id,
            ...(input.outcome === undefined ? {} : { outcome: input.outcome }),
            ...(input.doneWhen === undefined ? {} : { doneWhen: input.doneWhen }),
            ...(input.owner === undefined ? {} : { owner: input.owner }),
            ...(input.state === undefined ? {} : { state: input.state }),
            ...(input.dueAt === undefined ? {} : { dueAt: input.dueAt }),
            ...(input.retryAt === undefined ? {} : { retryAt: input.retryAt }),
            ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
          })
          .pipe(Effect.mapError(suiteFailure));
      }),
  ),
  suite_commitment_close: McpToolAccess.actsAsCallerOrExternal((input: SuiteCommitmentCloseInput) =>
    Effect.gen(function* () {
      const suite = yield* suiteAgentOrExternal(input.suite);
      const suites = yield* SuiteService.SuiteService;
      return yield* suites
        .closeCommitment({
          suiteId: suite.id,
          commitmentId: input.id,
          state: input.state,
          resolution: input.resolution,
          ...(input.evidence === undefined ? {} : { evidence: input.evidence }),
        })
        .pipe(Effect.mapError(suiteFailure));
    }),
  ),
  suite_commitment_list: McpToolAccess.readsAsCallerOrExternal((input: SuiteCommitmentListInput) =>
    Effect.gen(function* () {
      const suite = yield* suiteAgentOrExternal(input.suite);
      const suites = yield* SuiteService.SuiteService;
      const commitments = yield* suites
        .listCommitments({
          suiteId: suite.id,
          ...(input.includeClosed === undefined ? {} : { includeClosed: input.includeClosed }),
        })
        .pipe(Effect.mapError(suiteFailure));
      return { commitments: [...commitments] };
    }),
  ),
  suite_recall: McpToolAccess.readsAsCaller((input: SuiteRecallInput) =>
    Effect.gen(function* () {
      const suite = yield* suiteAgentOnly();
      const suites = yield* SuiteService.SuiteService;
      const [memories, commitments, summaries] = yield* Effect.all([
        suites.readMemories({ suiteId: suite.id }),
        suites.listCommitments({ suiteId: suite.id, includeClosed: true }),
        suites.listArtifacts(suite.id),
      ]).pipe(Effect.mapError(suiteFailure));
      const artifacts: Array<SuiteArtifact> = [];
      for (const summary of summaries.slice(0, RECALL_ARTIFACT_LIMIT)) {
        const artifact = yield* (
          suites
            .readArtifact({ suiteId: suite.id, name: summary.name })
            // An artifact removed between the listing and the read is simply not recalled.
            .pipe(
              Effect.catchTags({
                SuiteInputError: () => Effect.undefined,
              }),
              Effect.mapError(suiteFailure),
            )
        );
        if (artifact !== undefined) artifacts.push(artifact);
      }
      return recall({ query: input.query, memories, commitments, artifacts });
    }),
  ),
});
