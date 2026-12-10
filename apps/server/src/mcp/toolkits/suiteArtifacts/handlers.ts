import { OrchestratorMcpFailure } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { searchArtifacts } from "../../../suite/artifactSearch.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ARTIFACT_READ_LIMIT, artifactStoreOfCaller, readArtifactsUpTo } from "./store.ts";
import {
  SuiteArtifactsToolkit,
  type SuiteArtifactDeleteInput,
  type SuiteArtifactListInput,
  type SuiteArtifactReadInput,
  type SuiteArtifactSearchInput,
  type SuiteArtifactWriteInput,
} from "./tools.ts";

export const layer = McpToolAccess.toLayer(SuiteArtifactsToolkit, {
  suite_artifact_list: McpToolAccess.readsAsCallerOrExternal((input: SuiteArtifactListInput) =>
    Effect.gen(function* () {
      const { store } = yield* artifactStoreOfCaller(input.suite);
      const artifacts = yield* store.list();
      return { artifacts: [...artifacts] };
    }),
  ),
  suite_artifact_read: McpToolAccess.readsAsCallerOrExternal((input: SuiteArtifactReadInput) =>
    Effect.gen(function* () {
      const { store } = yield* artifactStoreOfCaller(input.suite);
      const artifact = yield* store.read(input.name);
      if (Option.isNone(artifact)) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `No artifact named '${input.name.trim()}'.`,
        });
      }
      return artifact.value;
    }),
  ),
  suite_artifact_search: McpToolAccess.readsAsCallerOrExternal((input: SuiteArtifactSearchInput) =>
    Effect.gen(function* () {
      const { store } = yield* artifactStoreOfCaller(input.suite);
      const { artifacts, omitted } = yield* readArtifactsUpTo(store);
      const searched = searchArtifacts(artifacts, input.query);
      const notes = [
        omitted === 0
          ? undefined
          : `${omitted} artifacts were left out unread; one search reads at most ${ARTIFACT_READ_LIMIT}.`,
        searched.note,
      ].filter((note) => note !== undefined);
      return {
        artifacts: searched.artifacts,
        ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
      };
    }),
  ),
  suite_artifact_write: McpToolAccess.actsAsCallerOrExternal((input: SuiteArtifactWriteInput) =>
    Effect.gen(function* () {
      const { store } = yield* artifactStoreOfCaller(input.suite);
      return yield* store.write({
        name: input.name,
        content: input.content,
        ...(input.expectedRevision === undefined
          ? {}
          : { expectedRevision: input.expectedRevision }),
      });
    }),
  ),
  suite_artifact_delete: McpToolAccess.actsAsCaller((input: SuiteArtifactDeleteInput) =>
    Effect.gen(function* () {
      const { store } = yield* artifactStoreOfCaller();
      return yield* store.delete(input.name);
    }),
  ),
});
