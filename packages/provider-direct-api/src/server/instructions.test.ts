import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import {
  KCODE_BROWSER_TOOL_INSTRUCTIONS,
  KCODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  KCodeOrchestrationSections,
} from "@kcode/provider-core/server/orchestrationInstructions";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@kcode/provider-core/server/runtimeInstructions";

import { buildDirectApiInstructions } from "./instructions.ts";

const makePolicy = (
  cwd: string,
  overrides: Partial<ProviderAdapter.ProviderAdapterRuntimePolicy> = {},
) =>
  ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: "approval-required",
    interactionMode: "default",
    cwd,
    ...overrides,
  });

const count = (text: string, needle: string): number => text.split(needle).length - 1;

describe("direct API instructions", () => {
  it.effect(
    "adds deferred KCode tool guidance, browser and device guidance, and runtime text",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-instr-" });
        yield* fs.writeFileString(path.join(cwd, "AGENTS.md"), "Project rule.");
        const system = yield* buildDirectApiInstructions({
          cwd,
          runtimePolicy: makePolicy(cwd, {
            agentInstructions: "User rule.",
            workspace: {
              folders: [
                { name: "app", path: cwd, isGitRepository: true },
                { name: "docs", path: path.join(cwd, "docs"), isGitRepository: false },
              ],
              extraRoots: [path.join(cwd, "docs")],
            },
          }),
          providerLabel: "OpenAI Compatible",
          model: "served-model",
          tools: ["read_file", "list_files", "edit_file", "write_file", "shell"],
          effort: "high",
          agentFeedback: "auto",
          mcp: { kcode: true, browser: true, device: true, failedServers: [] },
        });
        assert.include(system, KCodeOrchestrationSections(false).join("\n\n"));
        assert.include(system, KCODE_BROWSER_TOOL_INSTRUCTIONS.trim());
        assert.include(system, KCODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH);
        assert.include(system, "mcp__kcode__<tool>");
        assert.include(system, "mcp__kcode__tool_search");
        assert.include(system, "OpenAI Compatible harness");
        assert.include(system, "served-model");
        assert.include(system, "high reasoning effort");
        assert.include(system, "kcode_feedback");
        assert.include(system, PULL_REQUEST_LINKING_INSTRUCTIONS);
        assert.include(system, "<workspace_folders>");
        assert.equal(count(system, "<workspace_folders>"), 1);
        assert.include(system, "User rule.");
        assert.equal(count(system, "<runtime_info>"), 1);
        assert.include(system, "Project rule.");
        assert.isAbove(
          system.indexOf("<project_instructions>"),
          system.indexOf("mcp__kcode__tool_search"),
        );
        assert.isBelow(
          system.indexOf("<project_instructions>"),
          system.indexOf("<workspace_folders>"),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "leaves orchestration instructions out for coordinators but adds their persona once",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-instr-" });
        const system = yield* buildDirectApiInstructions({
          cwd,
          runtimePolicy: makePolicy(cwd, { agentRole: "maestro" }),
          providerLabel: "Anthropic Compatible",
          tools: ["read_file"],
          mcp: { kcode: true, browser: false, device: false, failedServers: [] },
        });
        assert.notInclude(system, KCodeOrchestrationSections(false)[0]!);
        assert.include(system, "You are Maestro");
        assert.include(system, "<maestro_knowledge>");
        assert.include(system, "mcp__kcode__tool_search");
        assert.equal(count(system, "You are Maestro"), 1);
        assert.equal(count(system, "<runtime_info>"), 1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "keeps today's composition when KCode's server is absent and names failed servers",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-instr-" });
        const system = yield* buildDirectApiInstructions({
          cwd,
          runtimePolicy: makePolicy(cwd, {
            agentRole: "maestro",
            agentInstructions: "User rule.",
            maestroInstructions: "Standing rule.",
          }),
          providerLabel: "OpenAI Compatible",
          tools: ["read_file", "list_files"],
          mcp: { kcode: false, browser: true, device: true, failedServers: ["linear", "jira"] },
        });
        assert.notInclude(system, KCodeOrchestrationSections(false)[0]!);
        assert.notInclude(system, "<runtime_info>");
        assert.notInclude(system, "kcode_feedback");
        assert.notInclude(system, KCODE_BROWSER_TOOL_INSTRUCTIONS.trim());
        assert.notInclude(system, KCODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH);
        assert.include(system, "KCode's own tools could not be reached in this turn");
        assert.include(system, "do not claim any action");
        assert.include(system, "User rule.");
        assert.include(system, "Standing rule.");
        assert.include(system, "linear, jira");
        assert.include(system, "not reachable in this turn: linear, jira.");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("omits coordinator guidance and failed server line when neither applies", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-instr-" });
      const system = yield* buildDirectApiInstructions({
        cwd,
        runtimePolicy: makePolicy(cwd),
        providerLabel: "OpenAI Compatible",
        tools: ["read_file"],
      });
      assert.notInclude(system, "could not be reached");
      assert.notInclude(system, "MCP servers");
      assert.notInclude(system, KCodeOrchestrationSections(false)[0]!);
      assert.notInclude(system, "<workspace_folders>");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("adds work guidance before tools and only names the tools that are offered", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-instr-" });
      const build = (tools: ReadonlyArray<string>) =>
        buildDirectApiInstructions({
          cwd,
          runtimePolicy: makePolicy(cwd),
          providerLabel: "OpenAI Compatible",
          tools,
        });
      const all = yield* build([
        "read_file",
        "list_files",
        "search_files",
        "edit_file",
        "write_file",
        "shell",
        "web_search",
        "web_fetch",
      ]);
      assert.isBelow(all.indexOf("## How to work"), all.indexOf("## Tools"));
      assert.include(all, "Put independent calls (reads, searches, fetches) in one reply");
      assert.include(all, "Chain related shell commands in one call.");
      assert.include(all, "Use `web_search` and `web_fetch` for facts");
      assert.include(all, "Start writing early and improve in place.");
      assert.notInclude(all, "Be concise and answer what the user asked.");

      const readOnly = yield* build(["read_file", "list_files", "search_files"]);
      assert.include(readOnly, "Put independent calls (reads, searches) in one reply");
      assert.include(
        readOnly,
        "Time-box research: about 10 steps of looking things up are enough before the first version of most results.",
      );
      assert.include(
        readOnly,
        "- Check the result once, fix what is wrong, then stop with a short final answer. Do not build test scripts for small visual details.",
      );
      assert.notInclude(readOnly, "web_search");
      assert.notInclude(readOnly, "web_fetch");
      assert.notInclude(readOnly, "edit_file");
      assert.notInclude(readOnly, "write_file");
      assert.notInclude(readOnly, "Chain related shell commands");

      const editNoWeb = yield* build(["read_file", "edit_file", "write_file", "shell"]);
      assert.include(editNoWeb, "Start writing early and improve in place.");
      assert.include(editNoWeb, "Chain related shell commands in one call.");
      assert.notInclude(editNoWeb, "web_search");
      assert.notInclude(editNoWeb, "web_fetch");
      assert.notInclude(editNoWeb, "fetches");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "adds large-file write guidance only when both write_file and edit_file are offered",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-instr-" });
        const line =
          "- Write a large file in parts: create a short skeleton with write_file that has unique placeholder markers, then replace one marker per edit_file call. One reply has an output limit, and a tool call cut off by it does not run.";
        const build = (tools: ReadonlyArray<string>) =>
          buildDirectApiInstructions({
            cwd,
            runtimePolicy: makePolicy(cwd),
            providerLabel: "OpenAI Compatible",
            tools,
          });
        assert.include(yield* build(["write_file", "edit_file"]), line);
        assert.notInclude(yield* build(["write_file"]), line);
        assert.notInclude(yield* build(["edit_file"]), line);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
