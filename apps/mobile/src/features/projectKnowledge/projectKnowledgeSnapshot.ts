import { errorDisplayMessage } from "@kcode/client-runtime/errors";
import type {
  ProjectKnowledgeErrorCode,
  ProjectKnowledgeImportMode,
  ProjectKnowledgeSnapshotImportResult,
  ProjectKnowledgeSnapshotInspection,
} from "@kcode/contracts";
import { msg } from "gt-react-native";

import { m, type MessageResolver } from "../../i18n/messages";

const SNAPSHOT_KIND = "project-knowledge";
const SNAPSHOT_ERROR_CODES: ReadonlySet<string> = new Set<ProjectKnowledgeErrorCode>([
  "not-found",
  "malformed-snapshot",
  "digest-mismatch",
  "wiki-run-in-progress",
  "cap-exceeded",
]);

export type SnapshotFileError = "invalid-json" | "not-snapshot";

export type SnapshotFileReadResult =
  | { readonly ok: true; readonly snapshot: unknown }
  | { readonly ok: false; readonly error: SnapshotFileError };

function slugifyTitle(title: string): string {
  const words = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .match(/[a-z0-9]+/g);
  const slug = (words ?? []).join("-").slice(0, 60).replace(/-+$/g, "");
  return slug === "" ? "project" : slug;
}

function exportDate(exportedAt: string): string {
  const iso = /^\d{4}-\d{2}-\d{2}/.exec(exportedAt.trim());
  if (iso !== null) return iso[0];
  const parsed = new Date(exportedAt);
  return Number.isNaN(parsed.getTime()) ? "0000-00-00" : parsed.toISOString().slice(0, 10);
}

/** `<project-title-slug>-knowledge-<YYYY-MM-DD>.json` for a project snapshot file. */
export function projectKnowledgeSnapshotFileName(title: string, exportedAt: string): string {
  return `${slugifyTitle(title)}-knowledge-${exportDate(exportedAt)}.json`;
}

/** Parses the picked file and rejects anything that is not a project knowledge snapshot bundle. */
export function parseProjectKnowledgeSnapshotFile(text: string): SnapshotFileReadResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: "invalid-json" };
  }
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    (value as { readonly kind?: unknown }).kind !== SNAPSHOT_KIND
  ) {
    return { ok: false, error: "not-snapshot" };
  }
  return { ok: true, snapshot: value };
}

export function snapshotTargetIsEmpty(
  inspection: Pick<ProjectKnowledgeSnapshotInspection, "current">,
): boolean {
  return (
    inspection.current.memories === 0 &&
    inspection.current.artifacts === 0 &&
    inspection.current.wikiPages === 0
  );
}

/** Replace when the target has nothing to lose; otherwise default to merging. */
export function snapshotDefaultImportMode(
  inspection: Pick<ProjectKnowledgeSnapshotInspection, "current">,
): ProjectKnowledgeImportMode {
  return snapshotTargetIsEmpty(inspection) ? "replace" : "merge";
}

export function snapshotMergeAddsNothing(
  inspection: Pick<ProjectKnowledgeSnapshotInspection, "merge">,
): boolean {
  return inspection.merge.memories === 0 && inspection.merge.artifacts === 0;
}

function errorCode(error: unknown): ProjectKnowledgeErrorCode | null {
  if (typeof error !== "object" || error === null || !("code" in error)) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" && SNAPSHOT_ERROR_CODES.has(code)
    ? (code as ProjectKnowledgeErrorCode)
    : null;
}

export function snapshotFileErrorMessage(
  error: SnapshotFileError,
  resolve: MessageResolver = m,
): string {
  return error === "invalid-json"
    ? resolve(msg("That file is not valid JSON."))
    : resolve(msg("That file is not a project knowledge snapshot."));
}

export function snapshotErrorMessage(error: unknown, resolve: MessageResolver = m): string {
  switch (errorCode(error)) {
    case "not-found":
      return resolve(msg("That project no longer exists."));
    case "malformed-snapshot":
      return resolve(msg("This file is not a valid project knowledge snapshot."));
    case "digest-mismatch":
      return resolve(
        msg(
          "This snapshot is damaged or was changed after it was exported, so nothing was imported.",
        ),
      );
    case "wiki-run-in-progress":
      return resolve(
        msg("A wiki run is in progress for this project. Try again when it finishes."),
      );
    case "cap-exceeded":
      return resolve(msg("This import would exceed this project's knowledge limits."));
    default:
      return errorDisplayMessage(error, resolve) ?? resolve(msg("Try again in a moment."));
  }
}

export function snapshotImportConfirmation(
  result: Pick<ProjectKnowledgeSnapshotImportResult, "memories" | "artifacts" | "wikiPages">,
  resolve: MessageResolver = m,
): string {
  return resolve(
    msg`Memory entries: ${{ memories: result.memories }}. Artifacts: ${{ artifacts: result.artifacts }}. Wiki pages: ${{ wikiPages: result.wikiPages }}. Search indexing continues in the background.`,
  );
}
