import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { KCodeProjectFileFromJson } from "./kcodeProjectFile.ts";

const decodeJson = Schema.decodeUnknownSync(KCodeProjectFileFromJson);

describe("KCodeProjectFileFromJson", () => {
  it("decodes lenient JSONC with comments and trailing commas", () => {
    const decoded = decodeJson(`{
      // team scripts
      "iconPath": "assets/logo.svg",
      "scripts": [
        { "name": "Dev", "command": "pnpm dev", "stopOnSettle": true, },
      ],
    }`);

    expect(decoded.iconPath).toBe("assets/logo.svg");
    expect(decoded.scripts?.[0]).toEqual({ name: "Dev", command: "pnpm dev", stopOnSettle: true });
  });
});
