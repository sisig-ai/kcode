import { OrchestratorMcpFailure } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { selectArtifactCandidateNames } from "../../../search/suiteArtifactSearch.ts";
import {
  fuseHits,
  homeSemanticHits,
  mirrorSemanticHits,
  windowAround,
  type SemanticHit,
} from "../../../search/suiteSearch.ts";
import { searchArtifacts, type ArtifactSearchHit } from "../../../suite/artifactSearch.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ARTIFACT_READ_LIMIT, artifactStoreOfCaller, readArtifactsByName } from "./store.ts";
import {
  SuiteArtifactsToolkit,
  type SuiteArtifactDeleteInput,
  type SuiteArtifactListInput,
  type SuiteArtifactReadInput,
  type SuiteArtifactSearchHit as SuiteArtifactSearchHitView,
  type SuiteArtifactSearchInput,
  type SuiteArtifactWriteInput,
} from "./tools.ts";

const ARTIFACT_RESULT_LIMIT = 10;
const ARTIFACT_EXCERPT_BUDGET = 6_000;
const HEADING = /^\s*(?:#{1,6})\s+(.*?)\s*$/;

const headingAt = (content: string, offset: number): string | null => {
  let heading: string | null = null;
  for (const line of content.slice(0, Math.max(0, offset)).split("\n")) {
    const matched = HEADING.exec(line);
    if (matched !== null) {
      const text = matched[1]!.replace(/\s+#+\s*$/, "").trim();
      heading = text.length === 0 ? null : text;
    }
  }
  return heading;
};

const lineOf = (content: string, offset: number): number =>
  content.slice(0, Math.min(Math.max(0, offset), content.length)).split("\n").length;

/** The hit a semantic-only artifact gets: one excerpt at the matched passage. */
const semanticHitOf = (
  artifact: {
    readonly name: string;
    readonly content: string;
    readonly revision: number;
    readonly updatedAt: string;
  },
  offset: number,
): ArtifactSearchHit => ({
  name: artifact.name,
  revision: artifact.revision,
  updatedAt: artifact.updatedAt,
  matches: [
    {
      line: lineOf(artifact.content, offset),
      heading: headingAt(artifact.content, offset),
      excerpt: windowAround(artifact.content, offset),
    },
  ],
});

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
      const summaries = yield* store.list();
      // Candidate names are chosen before any body loads: exact name matches first, with slots
      // reserved for above-floor semantic hits (home index only), then list-order fillers. A
      // mirrored Suite has no index, so its semantic pass runs over the loaded bodies below.
      let semantic: ReadonlyArray<SemanticHit> = [];
      if (store.homeSuiteId !== undefined) {
        semantic = yield* homeSemanticHits({
          query: input.query,
          domain: "artifact",
          suiteId: store.homeSuiteId,
          limit: ARTIFACT_RESULT_LIMIT,
        });
      }
      const selectedNames = selectArtifactCandidateNames({
        summaries,
        query: input.query,
        semantic,
        cap: ARTIFACT_READ_LIMIT,
        semanticReserve: ARTIFACT_RESULT_LIMIT,
      });
      const { artifacts, requested } = yield* readArtifactsByName(
        store,
        selectedNames,
        ARTIFACT_READ_LIMIT,
      );
      const omitted = Math.max(0, summaries.length - requested);
      const searched = searchArtifacts(artifacts, input.query);
      if (store.homeSuiteId === undefined) {
        semantic = yield* mirrorSemanticHits({
          query: input.query,
          passages: artifacts.map((artifact) => ({
            id: artifact.name,
            text: `${artifact.name}\n${artifact.content}`,
          })),
          limit: ARTIFACT_RESULT_LIMIT,
        });
      }
      const handled: Array<SuiteArtifactSearchHitView> = [];
      let note: string | undefined;
      if (semantic.length === 0) {
        handled.push(...(searched.artifacts as Array<SuiteArtifactSearchHitView>));
        note = searched.note;
      } else {
        const lexicalByName = new Map(searched.artifacts.map((hit) => [hit.name, hit]));
        const artifactByName = new Map(artifacts.map((artifact) => [artifact.name, artifact]));
        const offsetByName = new Map(semantic.map((hit) => [hit.id, hit.offset]));
        const fused = fuseHits(
          searched.artifacts.map((hit) => hit.name),
          semantic,
          searched.artifacts.length + semantic.length,
        );
        const merged: Array<ArtifactSearchHit> = [];
        for (const hit of fused) {
          const lexicalHit = lexicalByName.get(hit.id);
          if (lexicalHit !== undefined) {
            merged.push(lexicalHit);
            continue;
          }
          const artifact = artifactByName.get(hit.id);
          if (artifact === undefined) continue;
          merged.push(semanticHitOf(artifact, offsetByName.get(hit.id) ?? 0));
        }
        let used = 0;
        let omittedArtifacts = 0;
        let droppedMatches = 0;
        for (const hit of merged) {
          if (handled.length >= ARTIFACT_RESULT_LIMIT) {
            omittedArtifacts += 1;
            continue;
          }
          const fits: Array<SuiteArtifactSearchHitView["matches"][number]> = [];
          for (const match of hit.matches) {
            if (used + match.excerpt.length <= ARTIFACT_EXCERPT_BUDGET) {
              fits.push(match);
              used += match.excerpt.length;
            } else {
              droppedMatches += 1;
            }
          }
          if (hit.matches.length > 0 && fits.length === 0) {
            omittedArtifacts += 1;
            continue;
          }
          handled.push({ ...hit, matches: fits });
        }
        const notes: Array<string> = [];
        if (omittedArtifacts > 0) {
          notes.push(
            `${omittedArtifacts} more ${omittedArtifacts === 1 ? "artifact is" : "artifacts are"} left out to stay within the search limits; search with narrower words.`,
          );
        }
        if (droppedMatches > 0) {
          notes.push(
            `${droppedMatches} more ${droppedMatches === 1 ? "match is" : "matches are"} left out to stay within about ${ARTIFACT_EXCERPT_BUDGET} characters of excerpts.`,
          );
        }
        note = notes.length === 0 ? undefined : notes.join(" ");
      }
      const notes = [
        omitted === 0
          ? undefined
          : `${omitted} artifacts were left out unread; one search reads at most ${ARTIFACT_READ_LIMIT}.`,
        note,
      ].filter((entry) => entry !== undefined);
      return {
        artifacts: handled,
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
