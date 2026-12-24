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
    policy: { runtimeMode: "full-access" as const, agentRole: "maestro" as const },
  },
  {
    name: "suite coordinator",
    policy: { runtimeMode: "full-access" as const, agentRole: "suite" as const },
  },
  {
    name: "plan mode",
    policy: { runtimeMode: "full-access" as const, interactionMode: "plan" as const },
  },
  {
    name: "read-only sandbox",
    policy: {
      runtimeMode: "full-access" as const,
      sandboxPolicy: { type: "readOnly" },
    },
  },
];

describe("DirectApiAdapter lockdown", () => {
  it.effect(
    "model calls to shell, write_file and edit_file run nothing under restricted policies",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-direct-lockdown-" });

        for (const scenario of scenarios) {
          const cwd = path.join(root, scenario.name.replaceAll(" ", "-").replaceAll("/", "-"));
          yield* fs.makeDirectory(cwd, { recursive: true });
          yield* fs.writeFileString(path.join(cwd, "existing.txt"), "original\n");
          const tools = yield* makeToolRuntime;
          const fake = yield* makeFakeDirectApi({
            scripts: [
              textTurn({
                model: "served-model",
                text: "",
                toolCalls: [
                  toolCall("call_shell", "shell", { command: "printf spawned > spawned.txt" }),
                  toolCall("call_write", "write_file", { path: "new.txt", content: "new" }),
                  toolCall("call_edit", "edit_file", {
                    path: "existing.txt",
                    old_string: "original",
                    new_string: "changed",
                  }),
                ],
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

          assert.equal(fake.requests.length, 2, scenario.name);
          const results = fake.requests[1]!.entries.filter((entry) => entry.role === "tool");
          assert.equal(results.length, 3, scenario.name);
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
