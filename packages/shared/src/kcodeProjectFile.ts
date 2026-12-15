import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { KCodeProjectFile, KCODE_PROJECT_FILE_SCHEMA_URL } from "@kcode/contracts";

import { fromLenientJson } from "./schemaJson.ts";

export const KCodeProjectFileFromJson = fromLenientJson(KCodeProjectFile);

const decodeKCodeProjectFile = Schema.decodeExit(KCodeProjectFileFromJson);

export function parseKCodeProjectFile(contents: string): KCodeProjectFile | null {
  const decoded = decodeKCodeProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}

export function buildKCodeProjectFileJsonSchema(): Record<string, unknown> {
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
