import type { APIRoute } from "astro";

import { buildKCodeProjectFileJsonSchema } from "@kcode/shared/kcodeProjectFile";

export const GET: APIRoute = () =>
  new Response(`${JSON.stringify(buildKCodeProjectFileJsonSchema(), null, 2)}\n`, {
    headers: { "Content-Type": "application/json" },
  });
