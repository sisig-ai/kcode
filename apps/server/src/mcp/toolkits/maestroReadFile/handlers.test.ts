import { EnvironmentId } from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as MaestroReadFileHandlers from "./handlers.ts";
import { MaestroReadFileToolkit } from "./tools.ts";

const scope = (capabilities: ReadonlySet<McpInvocationContext.McpCapability>) =>
  ({
    environmentId: EnvironmentId.make("environment"),
    requestNamespace: "thread:maestro",
    capabilities,
    issuedAt: 0,
    thread: {
      threadId: "thread" as never,
      providerSessionId: "provider-session",
      providerInstanceId: "codex" as never,
    },
    client: undefined,
  }) as const;

const makeHarness = (capabilities: ReadonlySet<McpInvocationContext.McpCapability>) => {
  const dependencies = Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "kcode-maestro-read-file-test-" }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, scope(capabilities)),
  ).pipe(Layer.provideMerge(NodeServices.layer));
  const toolkit = MaestroReadFileToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(MaestroReadFileHandlers.layer).pipe(
        Layer.provide(dependencies),
      ),
    ),
  );
  return {
    dependencies,
    toolkit,
    call: (path: string) =>
      toolkit.pipe(
        Effect.flatMap((built) =>
          built.handle("maestro_read_file", { path }).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((chunks) => chunks.at(-1)?.result),
            Effect.provide(dependencies),
          ),
        ),
      ),
  };
};

it.effect("reads a bounded file inside the KCode state directory", () => {
  const harness = makeHarness(new Set(["orchestration"]));
  return Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(config.stateDir, "readable.txt");
    yield* fileSystem.makeDirectory(config.stateDir, { recursive: true });
    yield* fileSystem.writeFileString(file, "hello maestro");

    expect(yield* harness.call(file)).toEqual({
      path: file,
      contents: "hello maestro",
      bytes: 13,
    });
  }).pipe(Effect.provide(harness.dependencies));
});

it.effect("refuses files outside the allowed roots and inside secrets", () => {
  const harness = makeHarness(new Set(["orchestration"]));
  return Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;

    expect(yield* harness.call("/etc/passwd")).toMatchObject({ code: "invalid_request" });
    expect(yield* harness.call(path.join(config.secretsDir, "token"))).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.provide(harness.dependencies));
});

it.effect("requires the orchestration capability", () => {
  const harness = makeHarness(new Set(["pull-requests"]));
  return Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;

    expect(yield* harness.call(path.join(config.stateDir, "anything"))).toMatchObject({
      code: "capability_denied",
    });
  }).pipe(Effect.provide(harness.dependencies));
});
