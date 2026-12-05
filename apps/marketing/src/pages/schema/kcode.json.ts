import type { APIRoute } from "astro";

import { buildKCodeProjectFileJsonSchema } from "@kcode/shared/kcodeProjectFile";

// Rendered at build time; published at https://kcode.local/schema/kcode.json so
// kcode.json files can reference it via "$schema" for editor/LSP support.
export const GET: APIRoute = () =>
  new Response(`${JSON.stringify(buildKCodeProjectFileJsonSchema(), null, 2)}\n`, {
    headers: { "Content-Type": "application/json" },
  });
