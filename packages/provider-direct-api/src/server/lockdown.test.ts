import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@kcode/contracts";
import * as AdapterHarness from "@kcode/provider-testing/adapterHarness";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HostProcess from "@kcode/shared/HostProcess";

import { makeDirectApiAdapter } from "./adapter.ts";
import {
  dynamicReply,
  makeFakeDirectApi,
  textTurn,
  toolCall,
  usage,
} from "./fakeDirectApi.testkit.ts";
import { makeToolRuntime } from "./tools/runtime.ts";
import { WebTransportService, type WebTransport } from "./web/transport.ts";
import { makeRedactor } from "./wire/redact.ts";

const DRIVER = ProviderDriverKind.make("openaiCompatibleApi");
const INSTANCE = ProviderInstanceId.make("direct-api-lockdown");
const KEY = "fw_TESTKEY000000000000000000";
const TEST_ENVIRONMENT: NodeJS.ProcessEnv = {
  PATH: HostProcess.Environment.defaultValue().PATH ?? "",
  HOME: HostProcess.Environment.defaultValue().HOME ?? "",
};
const testLayer = Layer.mergeAll(AdapterHarness.testLayer(), FetchHttpClient.layer);

const scenarios = [
  {
    name: "maestro coordinator",
    policy: {
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      agentRole: "maestro" as const,
    },
    webDenied: true,
  },
  {
    name: "suite coordinator",
    policy: {
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      agentRole: "suite" as const,
    },
    webDenied: true,
  },
  {
    name: "plan mode",
    policy: {
      runtimeMode: "full-access" as const,
      interactionMode: "plan" as const,
    },
    webDenied: false,
  },
  {
    name: "read-only sandbox",
    policy: {
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      sandboxPolicy: { type: "readOnly" },
    },
    webDenied: true,
  },
];

describe("DirectApiAdapter lockdown", () => {
  it.effect(
    "model calls to shell, write_file, edit_file and web tools run nothing under restricted policies",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-lockdown-" });

        for (const scenario of scenarios) {
          const cwd = path.join(root, scenario.name.replaceAll(" ", "-").replaceAll("/", "-"));
          yield* fs.makeDirectory(cwd, { recursive: true });
          yield* fs.writeFileString(path.join(cwd, "existing.txt"), "original\n");
          let transportCalls = 0;
          const transport: WebTransport = {
            fetch: () => {
              transportCalls += 1;
              return Effect.die("Transport must not be called.");
            },
          };
          const tools = yield* makeToolRuntime.pipe(
            Effect.provideService(WebTransportService, transport),
          );
          const offered = tools.definitions(scenario.policy).map((definition) => definition.name);
          if (scenario.webDenied) {
            assert.deepEqual(offered, ["read_file", "list_files", "search_files"], scenario.name);
          } else {
            assert.include(offered, "web_fetch", scenario.name);
            assert.include(offered, "web_search", scenario.name);
          }
          const calls = [
            toolCall("call_shell", "shell", { command: "printf spawned > spawned.txt" }),
            toolCall("call_write", "write_file", { path: "new.txt", content: "new" }),
            toolCall("call_edit", "edit_file", {
              path: "existing.txt",
              old_string: "original",
              new_string: "changed",
            }),
            ...(scenario.webDenied
              ? [
                  toolCall("call_fetch", "web_fetch", { url: "https://example.com/" }),
                  toolCall("call_search", "web_search", { query: "example" }),
                ]
              : []),
          ];
          const fake = yield* makeFakeDirectApi({
            scripts: [
              textTurn({
                model: "served-model",
                text: "",
                toolCalls: calls,
                usage: usage(),
              }),
            ],
            fallback: dynamicReply(() => "Blocked, continuing."),
          });
          const adapter = yield* makeDirectApiAdapter({
            driver: DRIVER,
            instanceId: INSTANCE,
            providerLabel: "Test API",
            client: fake.client,
            tools,
            redact: makeRedactor([KEY]),
            maxSteps: 100,
            maxOutputTokens: undefined,
            environment: TEST_ENVIRONMENT,
            contextWindow: () => 128_000,
          });
          const harness = yield* AdapterHarness.open(adapter, {
            cwd,
            model: "requested-model",
            runtimePolicy: scenario.policy,
          });
          const thread = yield* harness.ensureThread();
          const { terminal } = yield* thread.turn("Try every forbidden tool");
          assert.equal(terminal.status, "completed", scenario.name);
          assert.isNull(terminal.failure, scenario.name);

          assert.equal(
            yield* fs.readFileString(path.join(cwd, "existing.txt")),
            "original\n",
            scenario.name,
          );
          assert.isFalse(yield* fs.exists(path.join(cwd, "new.txt")), scenario.name);
          assert.isFalse(yield* fs.exists(path.join(cwd, "spawned.txt")), scenario.name);
          assert.equal(transportCalls, 0, scenario.name);

          assert.equal(fake.requests.length, 2, scenario.name);
          const results = fake.requests[1]!.entries.filter((entry) => entry.role === "tool");
          assert.equal(results.length, calls.length, scenario.name);
          for (const result of results) {
            assert.equal(result.role, "tool", scenario.name);
            if (result.role !== "tool") continue;
            assert.isTrue(result.isError, scenario.name);
            assert.include(result.output, "Denied:", scenario.name);
          }
          yield* harness.assertCanonicalInvariants();
        }
      }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
