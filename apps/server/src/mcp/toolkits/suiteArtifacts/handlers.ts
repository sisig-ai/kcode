import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { artifactStoreOfCaller } from "./store.ts";
import {
  SuiteArtifactsToolkit,
  type SuiteArtifactDeleteInput,
  type SuiteArtifactReadInput,
  type SuiteArtifactWriteInput,
} from "./tools.ts";

export const layer = McpToolAccess.toLayer(SuiteArtifactsToolkit, {
  suite_artifact_list: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { store } = yield* artifactStoreOfCaller();
      const artifacts = yield* store.list();
      return { artifacts: [...artifacts] };
    }),
  ),
  suite_artifact_read: McpToolAccess.readsAsCaller((input: SuiteArtifactReadInput) =>
    Effect.gen(function* () {
      const { store } = yield* artifactStoreOfCaller();
      return yield* store.read(input.name);
    }),
  ),
  suite_artifact_write: McpToolAccess.actsAsCaller((input: SuiteArtifactWriteInput) =>
    Effect.gen(function* () {
      const { store } = yield* artifactStoreOfCaller();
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
