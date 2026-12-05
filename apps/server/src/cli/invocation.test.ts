import { assert, it } from "@effect/vitest";

import { formatCliCommand } from "./invocation.ts";

it("formats package runner commands from their cache entry paths", () => {
  for (const [entryPath, expected] of [
    ["/home/theo/.npm/_npx/abc123/node_modules/kcode/dist/bin.mjs", "npx kcode serve"],
    [
      "C:\\Users\\theo\\AppData\\Local\\npm-cache\\_npx\\abc\\node_modules\\kcode\\dist\\bin.mjs",
      "npx kcode serve",
    ],
    ["/home/theo/.cache/pnpm/dlx/abc/node_modules/kcode/dist/bin.mjs", "pnpm dlx kcode serve"],
    [
      "/home/theo/.local/share/pnpm/.pnpm/dlx/abc/node_modules/kcode/dist/bin.mjs",
      "pnpm dlx kcode serve",
    ],
    [
      "C:\\Users\\theo\\AppData\\Local\\pnpm-cache\\dlx\\abc\\node_modules\\kcode\\dist\\bin.mjs",
      "pnpm dlx kcode serve",
    ],
    ["/home/theo/.bun/install/cache/kcode@0.0.31/dist/bin.mjs", "bunx kcode serve"],
    ["/tmp/bunx-1000-kcode@latest/node_modules/kcode/dist/bin.mjs", "bunx kcode serve"],
    [
      "C:\\Users\\theo\\AppData\\Local\\Temp\\bunx-0-kcode@latest\\node_modules\\kcode\\dist\\bin.mjs",
      "bunx kcode serve",
    ],
  ] as const) {
    assert.equal(formatCliCommand({ subcommand: "serve", entryPath, version: "0.0.31" }), expected);
  }
});

it("treats stable installs as direct invocations", () => {
  for (const entryPath of [
    "/usr/local/lib/node_modules/kcode/dist/bin.mjs",
    "/home/theo/Code/work/kcode/apps/server/dist/bin.mjs",
    "/home/theo/.kcode/runtime/0.0.31/node_modules/kcode/dist/bin.mjs",
    "",
  ]) {
    assert.equal(
      formatCliCommand({ subcommand: "serve", entryPath, version: "0.0.31" }),
      "kcode serve",
    );
  }
});

it("re-suggests the prerelease channel only for prerelease builds", () => {
  for (const [version, expected] of [
    ["0.0.31-nightly.20260729", "npx kcode@nightly serve"],
    ["0.0.31-preview.20260729.1", "npx kcode@preview serve"],
    ["0.0.31-foo-preview.20260729.1", "npx kcode serve"],
    ["0.0.31", "npx kcode serve"],
  ] as const) {
    assert.equal(
      formatCliCommand({
        subcommand: "serve",
        entryPath: "/home/theo/.npm/_npx/abc123/node_modules/kcode/dist/bin.mjs",
        version,
      }),
      expected,
    );
  }
});

it("formats serve suggestions to match the launching command", () => {
  assert.equal(
    formatCliCommand({
      subcommand: "serve",
      entryPath: "/home/theo/.npm/_npx/abc/node_modules/kcode/dist/bin.mjs",
      version: "0.0.31-nightly.20260729",
    }),
    "npx kcode@nightly serve",
  );
  assert.equal(
    formatCliCommand({
      subcommand: "serve",
      entryPath: "/tmp/bunx-1000-kcode@latest/node_modules/kcode/dist/bin.mjs",
      version: "0.0.31",
    }),
    "bunx kcode serve",
  );
  assert.equal(
    formatCliCommand({
      subcommand: "serve",
      entryPath: "/usr/local/lib/node_modules/kcode/dist/bin.mjs",
      version: "0.0.31-nightly.20260729",
    }),
    "kcode serve",
  );
});
