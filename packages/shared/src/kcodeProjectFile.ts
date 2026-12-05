import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { KCodeProjectFile, KCODE_PROJECT_FILE_SCHEMA_URL } from "@kcode/contracts";

import { fromLenientJson } from "./schemaJson.ts";

/**
 * Codec between the raw `kcode.json` file contents (lenient JSONC string) and the
 * decoded {@link KCodeProjectFile}.
 */
export const KCodeProjectFileFromJson = fromLenientJson(KCodeProjectFile);

const decodeKCodeProjectFile = Schema.decodeExit(KCodeProjectFileFromJson);

/**
 * Decode raw `kcode.json` contents, treating invalid or malformed files as
 * absent. Clients use this to read optional defaults (scripts, thread env
 * mode) without surfacing decode errors to the user.
 */
export function parseKCodeProjectFile(contents: string): KCodeProjectFile | null {
  const decoded = decodeKCodeProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

/**
 * Build the publishable JSON Schema document for `kcode.json` (draft 2020-12).
 *
 * Served from the marketing site at {@link KCODE_PROJECT_FILE_SCHEMA_URL} so
 * editors get LSP support via a `$schema` reference.
 */
export function buildKCodeProjectFileJsonSchema(): Record<string, unknown> {
  // Closed objects, as before effect rc.113 changed the generator default;
  // editors then flag unknown keys in kcode.json.
  const document = Schema.toJsonSchemaDocument(KCodeProjectFile, { onExcessProperty: "error" });
  const jsonSchema: Record<string, unknown> = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: KCODE_PROJECT_FILE_SCHEMA_URL,
    ...document.schema,
  };
  if (document.definitions && Object.keys(document.definitions).length > 0) {
    jsonSchema.$defs = document.definitions;
  }
  return jsonSchema;
}
