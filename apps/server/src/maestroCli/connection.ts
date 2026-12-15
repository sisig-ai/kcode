import { AuthStandardClientScopes } from "@kcode/contracts";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { resolveCliAuthConfig } from "../cli/config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";

/**
 * The server the CLI talks to, with the bearer token for it. For a local server the token is a
 * session minted against that server's own auth database and revoked when the caller's scope
 * closes, so the connection effect must run inside `Effect.scoped`.
 */
export interface MaestroConnection {
  readonly origin: string;
  readonly token: Redacted.Redacted<string>;
  /** Display name of the server: its host, with port when present. */
  readonly label: string;
  /** True when the server is the running local server discovered on this machine. */
  readonly local: boolean;
}

export class MaestroInvalidUrlError extends Schema.TaggedError<MaestroInvalidUrlError>()(
  "MaestroInvalidUrlError",
  { url: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return `Invalid server URL '${this.url}'. Pass an origin like http://127.0.0.1:3773 or https://my-server:3773.`;
  }
}

export class MaestroMissingTokenError extends Schema.TaggedError<MaestroMissingTokenError>()(
  "MaestroMissingTokenError",
  { origin: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return [
      `No token for the KCode server at ${this.origin}.`,
      "On that host, run `kcode auth session issue --token-only`, then pass the token with --token or set KCODE_TOKEN.",
    ].join(" ");
  }
}

export class MaestroServerNotRunningError extends Schema.TaggedError<MaestroServerNotRunningError>()(
  "MaestroServerNotRunningError",
  { baseDir: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return [
      `No running KCode server uses ${this.baseDir}.`,
      "Start one with `kcode serve`, open KCode Desktop, or pass --url and --token (or set KCODE_URL and KCODE_TOKEN).",
    ].join(" ");
  }
}

// Matches SessionStore's default session TTL. A WebSocket upgrade checks the bearer once and
// per-call authorization only reads the scopes captured then, so an open socket outlives the
// TTL; the HTTP history page re-authenticates per request, which is what this bound limits.
const SESSION_TTL = Duration.days(30);
const SESSION_LABEL = "kcode maestro cli";

const nonEmptyOption = (value: Option.Option<string>): Option.Option<string> =>
  Option.filter(value, (candidate) => candidate.trim().length > 0);

/** A user-typed origin with no trailing slash, or a tagged error naming the expected shape. */
const normalizeMaestroOrigin = (raw: string): Effect.Effect<string, MaestroInvalidUrlError> =>
  Effect.suspend(() => {
    const trimmed = raw.trim();
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return Effect.fail(new MaestroInvalidUrlError({ url: raw }));
    }
    if (
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.host.length === 0 ||
      url.username.length > 0 ||
      url.password.length > 0 ||
      url.search.length > 0 ||
      url.hash.length > 0
    ) {
      return Effect.fail(new MaestroInvalidUrlError({ url: raw }));
    }
    const path = url.pathname.replace(/\/+$/u, "");
    return Effect.succeed(`${url.origin}${path}`);
  });

const hostOf = (origin: string): string => new URL(origin).host;

type LocalDiscovery =
  | {
      readonly _tag: "found";
      readonly config: ServerConfig.ServerConfig["Service"];
      readonly origin: string;
    }
  | { readonly _tag: "missing"; readonly baseDir: string };

const discoverLocalServer = Effect.fn("MaestroConnection.discoverLocalServer")(function* (
  baseDir: Option.Option<string>,
) {
  const config = yield* resolveCliAuthConfig({ baseDir }, Option.none(), {
    quietLogs: true,
    prepareDirectories: false,
  });
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtimeState)) {
    return { _tag: "missing", baseDir: config.baseDir } satisfies LocalDiscovery;
  }
  const origin = yield* normalizeMaestroOrigin(runtimeState.value.origin).pipe(
    Effect.catchTags({ MaestroInvalidUrlError: () => Effect.succeed(runtimeState.value.origin) }),
  );
  return { _tag: "found", config, origin } satisfies LocalDiscovery;
});

/**
 * Mints a session in the running server's own database; revoked when the caller's scope closes.
 * The auth layer is built into that same scope, so the revoke still runs against a live layer:
 * providing it only around the mint would tear the layer down here and leak the session.
 */
const mintLocalToken = Effect.fn("MaestroConnection.mintLocalToken")(function* (
  config: ServerConfig.ServerConfig["Service"],
) {
  const context = yield* Layer.build(
    EnvironmentAuth.layerRuntime.pipe(
      Layer.provide(ServerConfig.layer(config)),
      Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
    ),
  );
  const mint = Effect.gen(function* () {
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const issued = yield* Effect.acquireRelease(
      environmentAuth.issueSession({
        scopes: AuthStandardClientScopes,
        subject: "cli",
        label: SESSION_LABEL,
        ttl: SESSION_TTL,
      }),
      ({ sessionId }) =>
        environmentAuth.revokeSession(sessionId).pipe(Effect.ignore({ log: true })),
    );
    return issued.token;
  });
  return yield* mint.pipe(Effect.provideContext(context));
});

/**
 * Resolves the server origin and bearer token. Precedence per value: --url/--token flag, then
 * KCODE_URL/KCODE_TOKEN, then the running local server. A URL with no token fails unless the
 * URL is that local server, whose token this machine can mint. Scoped: a locally minted token
 * is revoked at scope close.
 */
export const resolveMaestroConnection = Effect.fn("MaestroConnection.resolve")(function* (flags: {
  readonly url: Option.Option<string>;
  readonly token: Option.Option<string>;
  readonly baseDir: Option.Option<string>;
}) {
  const envUrl = nonEmptyOption(yield* Config.String("KCODE_URL").pipe(Config.option));
  // oxlint-disable-next-line kcode/prefer-redacted-config -- The Maestro CLI passes this token straight to its client; moving it to Config.Redacted is tracked lint debt.
  const envToken = nonEmptyOption(yield* Config.String("KCODE_TOKEN").pipe(Config.option));
  const flagUrl = nonEmptyOption(flags.url);
  const flagToken = nonEmptyOption(flags.token);
  const explicitToken = Option.orElse(flagToken, () => envToken);
  const explicitUrl = Option.orElse(flagUrl, () => envUrl);

  if (Option.isSome(explicitUrl)) {
    const origin = yield* normalizeMaestroOrigin(explicitUrl.value);
    if (Option.isSome(explicitToken)) {
      return {
        origin,
        token: Redacted.make(explicitToken.value),
        label: hostOf(origin),
        local: false,
      } satisfies MaestroConnection;
    }
    const discovered = yield* discoverLocalServer(flags.baseDir);
    if (discovered._tag === "found" && discovered.origin === origin) {
      const token = yield* mintLocalToken(discovered.config);
      return {
        origin,
        token: Redacted.make(token),
        label: hostOf(origin),
        local: true,
      } satisfies MaestroConnection;
    }
    return yield* new MaestroMissingTokenError({ origin });
  }

  const discovered = yield* discoverLocalServer(flags.baseDir);
  if (discovered._tag === "missing") {
    return yield* new MaestroServerNotRunningError({ baseDir: discovered.baseDir });
  }
  const token = Option.getOrUndefined(explicitToken) ?? (yield* mintLocalToken(discovered.config));
  return {
    origin: discovered.origin,
    token: Redacted.make(token),
    label: hostOf(discovered.origin),
    local: true,
  } satisfies MaestroConnection;
});
