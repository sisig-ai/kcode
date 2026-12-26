import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type { ToolContext, ToolPolicyInput, ToolRuntime } from "../types.ts";
import type { ToolServices } from "./paths.ts";
import { makeToolRuntime } from "./runtime.ts";
import { TOOL_NAMES, isRoutineShellCommand, type ToolName } from "./policy.ts";
import type * as Scope from "effect/Scope";

const ALL_TOOLS: ReadonlyArray<ToolName> = [...TOOL_NAMES];
const READ_TOOLS: ReadonlyArray<ToolName> = ["read_file", "list_files", "search_files"];
const TOOL_DISPLAY_KINDS: Readonly<Record<ToolName, string>> = {
  read_file: "read",
  list_files: "list",
  search_files: "search",
  edit_file: "file_change",
  write_file: "file_change",
  shell: "command",
  web_fetch: "web",
  web_search: "web",
  propose_plan: "plan",
};

const basePolicy = (overrides: Partial<ToolPolicyInput> = {}): ToolPolicyInput => ({
  runtimeMode: "full-access",
  interactionMode: "default",
  ...overrides,
});

const toolCall = (name: string, args: unknown) => ({
  id: "call_1",
  name,
  arguments: JSON.stringify(args),
});

const makeContext = (cwd: string, overrides: Partial<ToolContext> = {}): ToolContext => ({
  cwd,
  extraRoots: [],
  readablePaths: new Set(),
  environment: { PATH: process.env.PATH, HOME: process.env.HOME },
  redact: (text) => text,
  ...overrides,
});

const argsFor = (tool: ToolName): unknown => {
  switch (tool) {
    case "read_file":
      return { path: "existing.txt" };
    case "list_files":
      return { path: "." };
    case "search_files":
      return { pattern: "original" };
    case "edit_file":
      return { path: "existing.txt", old_string: "original", new_string: "changed" };
    case "write_file":
      return { path: "new.txt", content: "new" };
    case "shell":
      return { command: "printf changed > shell-effect.txt" };
    case "web_fetch":
      return { url: "https://example.com/" };
    case "web_search":
      return { query: "example" };
    case "propose_plan":
      return { plan: "# Plan" };
  }
};

interface ModeCase {
  readonly name: string;
  readonly policy: ToolPolicyInput;
  readonly available: ReadonlyArray<ToolName>;
  readonly decisions: Readonly<Record<ToolName, "run" | "ask" | "deny">>;
}

const MODES: ReadonlyArray<ModeCase> = [
  {
    name: "approval-required",
    policy: basePolicy({ runtimeMode: "approval-required" }),
    available: [...READ_TOOLS, "edit_file", "write_file", "shell", "web_fetch", "web_search"],
    decisions: {
      read_file: "run",
      list_files: "run",
      search_files: "run",
      edit_file: "ask",
      write_file: "ask",
      shell: "ask",
      web_fetch: "ask",
      web_search: "ask",
      propose_plan: "deny",
    },
  },
  {
    name: "auto-accept-edits",
    policy: basePolicy({ runtimeMode: "auto-accept-edits" }),
    available: [...READ_TOOLS, "edit_file", "write_file", "shell", "web_fetch", "web_search"],
    decisions: {
      read_file: "run",
      list_files: "run",
      search_files: "run",
      edit_file: "run",
      write_file: "run",
      shell: "ask",
      web_fetch: "ask",
      web_search: "ask",
      propose_plan: "deny",
    },
  },
  {
    name: "auto",
    policy: basePolicy({ runtimeMode: "auto" }),
    available: [...READ_TOOLS, "edit_file", "write_file", "shell", "web_fetch", "web_search"],
    decisions: {
      read_file: "run",
      list_files: "run",
      search_files: "run",
      edit_file: "run",
      write_file: "run",
      shell: "ask",
      web_fetch: "run",
      web_search: "run",
      propose_plan: "deny",
    },
  },
  {
    name: "full-access",
    policy: basePolicy({ runtimeMode: "full-access" }),
    available: [...READ_TOOLS, "edit_file", "write_file", "shell", "web_fetch", "web_search"],
    decisions: {
      read_file: "run",
      list_files: "run",
      search_files: "run",
      edit_file: "run",
      write_file: "run",
      shell: "run",
      web_fetch: "run",
      web_search: "run",
      propose_plan: "deny",
    },
  },
  {
    name: "plan",
    policy: basePolicy({ runtimeMode: "full-access", interactionMode: "plan" }),
    available: [...READ_TOOLS, "propose_plan", "web_fetch", "web_search"],
    decisions: {
      read_file: "run",
      list_files: "run",
      search_files: "run",
      edit_file: "deny",
      write_file: "deny",
      shell: "deny",
      web_fetch: "run",
      web_search: "run",
      propose_plan: "run",
    },
  },
  {
    name: "maestro",
    policy: basePolicy({ runtimeMode: "full-access", agentRole: "maestro" }),
    available: READ_TOOLS,
    decisions: {
      read_file: "run",
      list_files: "run",
      search_files: "run",
      edit_file: "deny",
      write_file: "deny",
      shell: "deny",
      web_fetch: "deny",
      web_search: "deny",
      propose_plan: "deny",
    },
  },
  {
    name: "suite",
    policy: basePolicy({ runtimeMode: "full-access", agentRole: "suite" }),
    available: READ_TOOLS,
    decisions: {
      read_file: "run",
      list_files: "run",
      search_files: "run",
      edit_file: "deny",
      write_file: "deny",
      shell: "deny",
      web_fetch: "deny",
      web_search: "deny",
      propose_plan: "deny",
    },
  },
  {
    name: "read-only sandbox",
    policy: basePolicy({ runtimeMode: "full-access", sandboxPolicy: { type: "readOnly" } }),
    available: READ_TOOLS,
    decisions: {
      read_file: "run",
      list_files: "run",
      search_files: "run",
      edit_file: "deny",
      write_file: "deny",
      shell: "deny",
      web_fetch: "deny",
      web_search: "deny",
      propose_plan: "deny",
    },
  },
];

const withEnvironment = <A, E>(effect: Effect.Effect<A, E, ToolServices | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer));

describe("tool permission matrix", () => {
  it.effect("matches every tool and mode in definitions and prepare", () =>
    withEnvironment(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-policy-" });
        yield* fs.writeFileString(`${cwd}/existing.txt`, "original\n");
        const context = makeContext(cwd);
        const runtime: ToolRuntime = yield* makeToolRuntime;
        for (const mode of MODES) {
          const definitionNames = runtime
            .definitions(mode.policy)
            .map((definition) => definition.name);
          expect([...definitionNames].sort(), `${mode.name} definitions`).toEqual(
            [...mode.available].sort(),
          );
          for (const tool of ALL_TOOLS) {
            const prepared = yield* runtime.prepare(
              toolCall(tool, argsFor(tool)),
              mode.policy,
              context,
            );
            expect(prepared.decision.type, `${mode.name} ${tool}`).toBe(mode.decisions[tool]);
            expect(prepared.display.kind, `${mode.name} ${tool} display`).toBe(
              TOOL_DISPLAY_KINDS[tool],
            );
            if (mode.decisions[tool] === "deny") {
              expect(definitionNames, `${mode.name} ${tool} hidden`).not.toContain(tool);
            }
          }
        }
      }),
    ),
  );

  it.effect("enforces denied file and shell calls inside run", () =>
    withEnvironment(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-denied-" });
        yield* fs.writeFileString(`${cwd}/existing.txt`, "original\n");
        const context = makeContext(cwd);
        const runtime = yield* makeToolRuntime;
        const deniedModes: ReadonlyArray<{
          readonly name: string;
          readonly policy: ToolPolicyInput;
        }> = [
          {
            name: "plan",
            policy: basePolicy({ runtimeMode: "full-access", interactionMode: "plan" }),
          },
          {
            name: "maestro",
            policy: basePolicy({ runtimeMode: "full-access", agentRole: "maestro" }),
          },
          { name: "suite", policy: basePolicy({ runtimeMode: "full-access", agentRole: "suite" }) },
          {
            name: "read-only",
            policy: basePolicy({ runtimeMode: "full-access", sandboxPolicy: { type: "readOnly" } }),
          },
        ];
        for (const mode of deniedModes) {
          for (const tool of ["shell", "write_file", "edit_file"] as const) {
            const prepared = yield* runtime.prepare(
              toolCall(tool, argsFor(tool)),
              mode.policy,
              context,
            );
            expect(prepared.decision.type, `${mode.name} ${tool}`).toBe("deny");
            const result = yield* prepared.run(() => Effect.void);
            expect(result.isError, `${mode.name} ${tool} run`).toBe(true);
            expect(yield* fs.exists(`${cwd}/new.txt`), `${mode.name} ${tool} new file`).toBe(false);
            expect(
              yield* fs.exists(`${cwd}/shell-effect.txt`),
              `${mode.name} ${tool} shell file`,
            ).toBe(false);
            expect(
              yield* fs.readFileString(`${cwd}/existing.txt`),
              `${mode.name} ${tool} edit`,
            ).toBe("original\n");
          }
        }
      }),
    ),
  );

  it("classifies at least 25 routine command cases", () => {
    const allowed = [
      "ls",
      "ls -la",
      "pwd",
      "cat a.txt",
      "cat ./a.txt",
      "head -n 5 a.txt",
      "tail -n 20 a.txt",
      "wc -l a.txt",
      "grep foo a.txt",
      "grep -i foo a.txt",
      "grep -e foo a.txt",
      "ls src/sub",
      "cat a-b_c.ts",
      "grep foo:bar a.txt",
      "ls .",
      "wc -c README.md",
      "grep -n pattern file.txt",
    ];
    const denied = [
      "cat ../x",
      "cat /etc/passwd",
      "ls;rm x",
      "grep $(id)",
      "FOO=1 ls",
      'cat "a b.txt"',
      "cat a.txt | wc -l",
      "cat a.txt > out",
      "cat a.txt && ls",
      "cat *.ts",
      "cat ~/x",
      "cat sub/../x",
      "rm a.txt",
      "cat a.txt\nls",
      "cat `id`",
      "cat a.txt & ls",
      "grep --file=/etc/passwd a.txt",
      "grep -f/etc/passwd x",
      "grep -R foo .",
      "grep -F foo a.txt",
      "grep -L foo a.txt",
      "wc --files0-from=x",
      "tail -f a.txt",
      "grep --recursive foo .",
    ];
    expect([...allowed, ...denied].length).toBeGreaterThanOrEqual(25);
    for (const command of allowed) expect(isRoutineShellCommand(command), command).toBe(true);
    for (const command of denied) expect(isRoutineShellCommand(command), command).toBe(false);
  });

  it.effect("asks for auto-mode commands that follow a symlink out of the roots", () =>
    withEnvironment(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-routine-" });
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-routine-out-" });
        yield* fs.writeFileString(`${cwd}/inside.txt`, "inside\n");
        yield* fs.writeFileString(`${outside}/secret.txt`, "secret\n");
        yield* fs.symlink(`${outside}/secret.txt`, `${cwd}/link-out`);
        const context = makeContext(cwd);
        const runtime = yield* makeToolRuntime;
        const auto = basePolicy({ runtimeMode: "auto" });
        const allowed = yield* runtime.prepare(
          toolCall("shell", { command: "cat inside.txt" }),
          auto,
          context,
        );
        expect(allowed.decision.type).toBe("run");
        for (const command of ["cat link-out", "cat ../outside.txt", "ls;rm x", "FOO=1 ls"]) {
          const prepared = yield* runtime.prepare(toolCall("shell", { command }), auto, context);
          expect(prepared.decision.type, command).toBe("ask");
        }
      }),
    ),
  );

  it.effect("denies unknown tools, malformed JSON, excess properties, and bad paths", () =>
    withEnvironment(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-prepare-deny-" });
        const context = makeContext(cwd);
        const runtime = yield* makeToolRuntime;
        const policy = basePolicy();
        const unknown = yield* runtime.prepare(
          { id: "c1", name: "run_unknown", arguments: "{}" },
          policy,
          context,
        );
        expect(unknown.decision.type).toBe("deny");
        const malformed = yield* runtime.prepare(
          { id: "c2", name: "read_file", arguments: "{bad" },
          policy,
          context,
        );
        expect(malformed.decision.type).toBe("deny");
        const excess = yield* runtime.prepare(
          toolCall("read_file", { path: "a.txt", extra: true }),
          policy,
          context,
        );
        expect(excess.decision.type).toBe("deny");
        const escape = yield* runtime.prepare(
          toolCall("read_file", { path: "../x" }),
          policy,
          context,
        );
        expect(escape.decision.type).toBe("deny");
      }),
    ),
  );
});

describe("web tool permission prompts", () => {
  it.effect("asks with the permission kind and names the host or query", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-web-policy-" });
      const runtime = yield* makeToolRuntime;
      const policy = basePolicy({ runtimeMode: "approval-required" });
      const context = makeContext(cwd);
      const fetchCall = yield* runtime.prepare(
        toolCall("web_fetch", { url: "https://docs.example.com/page" }),
        policy,
        context,
      );
      expect(fetchCall.decision.type).toBe("ask");
      if (fetchCall.decision.type === "ask") {
        expect(fetchCall.decision.kind).toBe("permission");
        expect(fetchCall.decision.prompt).toContain("docs.example.com");
      }
      expect(fetchCall.sessionGrantKey).toBe("web_fetch:docs.example.com");

      const searchCall = yield* runtime.prepare(
        toolCall("web_search", { query: "mekanism sps" }),
        policy,
        context,
      );
      expect(searchCall.decision.type).toBe("ask");
      if (searchCall.decision.type === "ask") {
        expect(searchCall.decision.kind).toBe("permission");
        expect(searchCall.decision.prompt).toContain("mekanism sps");
      }
      expect(searchCall.sessionGrantKey).toBe("web_search");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("propose_plan", () => {
  it.effect("returns redacted plan markdown only in plan mode", () =>
    withEnvironment(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-plan-" });
        const context = makeContext(cwd, {
          redact: (text) => text.replaceAll("SECRET", "[REDACTED]"),
        });
        const runtime = yield* makeToolRuntime;
        const planPolicy = basePolicy({ interactionMode: "plan" });
        const prepared = yield* runtime.prepare(
          toolCall("propose_plan", { plan: "# Plan\nSECRET" }),
          planPolicy,
          context,
        );
        expect(prepared.decision.type).toBe("run");
        const result = yield* prepared.run(() => Effect.void);
        expect(result.isError).toBe(false);
        expect(result.planMarkdown).toBe("# Plan\n[REDACTED]");
        expect(result.output).toBe(
          "The plan was shown to the user. Stop here and wait for their answer.",
        );
        const notPlan = yield* runtime.prepare(
          toolCall("propose_plan", { plan: "# Plan" }),
          basePolicy(),
          context,
        );
        expect(notPlan.decision.type).toBe("deny");
      }),
    ),
  );
});
