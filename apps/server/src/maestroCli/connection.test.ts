// @effect-diagnostics nodeBuiltinImport:off -- Junction fixtures work without symlink privileges on Windows.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId, AuthStandardClientScopes } from "@kcode/contracts";
import * as NetService from "@kcode/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import { vi } from "vite-plus/test";

import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { resolveMaestroConnection } from "./connection.ts";

const authCalls = vi.hoisted(() => ({
  issued: [] as Array<{
    readonly subject: string | undefined;
    readonly label: string | undefined;
    readonly scopes: ReadonlyArray<string> | undefined;
  }>,
  revoked: [] as Array<string>,
}));

vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueSession: (input) =>
        Effect.map(DateTime.now, (now) => {
          authCalls.issued.push({
            subject: input?.subject,
            label: input?.label,
            scopes: input?.scopes,
          });
          return {
            sessionId: AuthSessionId.make("test-session"),
            token: "local-token",
            method: "bearer-access-token" as const,
            scopes: input?.scopes ?? AuthStandardClientScopes,
            subject: input?.subject ?? "cli",
            client: { deviceType: "bot" as const },
            expiresAt: now,
          };
        }),
      revokeSession: (sessionId) =>
        Effect.sync(() => {
          authCalls.revoked.push(sessionId);
          return true;
        }),
    }),
  };
});

const testLayer = (env: Record<string, string>) =>
  Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    NetService.layer,
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: { KCODE_PORT: "3773", ...env } })),
  );

const noFlags = {
  url: Option.none<string>(),
  token: Option.none<string>(),
  baseDir: Option.none<string>(),
};

const persistLocalServer = Effect.fn("test.persistLocalServer")(function* (baseDir: string) {
  const path = yield* Path.Path;
  yield* persistServerRuntimeState({
    path: path.join(baseDir, "userdata", "server-runtime.json"),
    state: yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 3_773,
    }),
  });
});

it.effect("flags beat env for url and token, and the URL loses its trailing slash", () =>
  Effect.gen(function* () {
    const connection = yield* resolveMaestroConnection({
      url: Option.some("https://flag.example:9443/"),
      token: Option.some("flag-token"),
      baseDir: Option.none(),
    });
    assert.strictEqual(connection.origin, "https://flag.example:9443");
    assert.strictEqual(Redacted.value(connection.token), "flag-token");
    assert.strictEqual(connection.label, "flag.example:9443");
    assert.strictEqual(connection.local, false);
  }).pipe(
    Effect.provide(
      testLayer({
        KCODE_URL: "https://env.example:8443",
        KCODE_TOKEN: "env-token",
      }),
    ),
  ),
);

it.effect("env supplies url and token when flags are absent", () =>
  Effect.gen(function* () {
    const connection = yield* resolveMaestroConnection(noFlags);
    assert.strictEqual(connection.origin, "https://env.example:8443");
    assert.strictEqual(Redacted.value(connection.token), "env-token");
    assert.strictEqual(connection.local, false);
  }).pipe(
    Effect.provide(
      testLayer({
        KCODE_URL: "https://env.example:8443",
        KCODE_TOKEN: "env-token",
      }),
    ),
  ),
);

it.effect("a URL without a scheme fails with the expected origin shape", () =>
  Effect.gen(function* () {
    const error = yield* resolveMaestroConnection({
      url: Option.some("127.0.0.1:3773"),
      token: Option.some("token"),
      baseDir: Option.none(),
    }).pipe(Effect.flip);
    assert.strictEqual(error._tag, "MaestroInvalidUrlError");
    assert.include(error.message, "http://127.0.0.1:3773");
  }).pipe(Effect.provide(testLayer({}))),
);

it.effect("a remote URL without a token tells the user how to mint one on that host", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-maestro-no-token-" });
    const error = yield* resolveMaestroConnection({
      url: Option.some("https://remote.example:3773"),
      token: Option.none(),
      baseDir: Option.some(baseDir),
    }).pipe(Effect.flip);
    assert.strictEqual(error._tag, "MaestroMissingTokenError");
    assert.include(error.message, "kcode auth session issue --token-only");
    assert.include(error.message, "--token");
    assert.include(error.message, "KCODE_TOKEN");
  }).pipe(Effect.provide(testLayer({}))),
);

it.effect("local discovery mints a scoped session and revokes it when the scope closes", () =>
  Effect.gen(function* () {
    authCalls.issued.length = 0;
    authCalls.revoked.length = 0;
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-maestro-local-" });
    yield* persistLocalServer(baseDir);

    const connection = yield* resolveMaestroConnection({
      ...noFlags,
      baseDir: Option.some(baseDir),
    }).pipe(Effect.scoped);

    assert.strictEqual(connection.origin, "http://127.0.0.1:3773");
    assert.strictEqual(Redacted.value(connection.token), "local-token");
    assert.strictEqual(connection.label, "127.0.0.1:3773");
    assert.strictEqual(connection.local, true);
    assert.strictEqual(authCalls.issued.length, 1);
    assert.strictEqual(authCalls.issued[0]?.subject, "cli");
    assert.strictEqual(authCalls.issued[0]?.label, "kcode maestro cli");
    assert.deepStrictEqual(authCalls.issued[0]?.scopes, [...AuthStandardClientScopes]);
    assert.deepStrictEqual(authCalls.revoked, ["test-session"]);
  }).pipe(Effect.provide(testLayer({}))),
);

it.effect("a local URL without a token mints against the discovered server", () =>
  Effect.gen(function* () {
    authCalls.issued.length = 0;
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-maestro-local-url-" });
    yield* persistLocalServer(baseDir);

    const connection = yield* resolveMaestroConnection({
      url: Option.some("http://127.0.0.1:3773/"),
      token: Option.none(),
      baseDir: Option.some(baseDir),
    }).pipe(Effect.scoped);

    assert.strictEqual(connection.origin, "http://127.0.0.1:3773");
    assert.strictEqual(Redacted.value(connection.token), "local-token");
    assert.strictEqual(connection.local, true);
    assert.strictEqual(authCalls.issued.length, 1);
  }).pipe(Effect.provide(testLayer({}))),
);

it.effect("no local server fails with how to start one or pass a url", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-maestro-absent-" });
    const error = yield* resolveMaestroConnection({
      ...noFlags,
      baseDir: Option.some(baseDir),
    }).pipe(Effect.flip);
    assert.strictEqual(error._tag, "MaestroServerNotRunningError");
    assert.include(error.message, "kcode serve");
    assert.include(error.message, "KCode Desktop");
    assert.include(error.message, "--url");
  }).pipe(Effect.provide(testLayer({}))),
);
