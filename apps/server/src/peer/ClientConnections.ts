import {
  type AuthEnvironmentScope,
  type AuthMcpClientAccess,
  AuthAccessTokenResult,
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthPairingCredentialResult,
  type AuthSessionId,
  AuthSessionState,
  AuthStandardClientScopes,
  AuthTokenExchangeGrantType,
  type ClientConnectionPairInput,
  type ClientConnectionShareInput,
  type ClientConnectionSummary,
  type ClientConnectionUnshareInput,
  EnvironmentId,
  managedCapabilityDenial,
  type PeerLink,
  PeerLinkError,
  type PeerLinkClientPairingResult,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import { isLocalLoopbackHost, isTailnetHost } from "@kcode/shared/hostClassification";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as PeerLinks from "./PeerLinks.ts";

const CONNECTIONS_SECRET_NAME = "client-connections";

const StoredConnection = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  urls: Schema.Array(TrimmedNonEmptyString),
  token: Schema.String,
  expiresAt: Schema.String,
  desktopLocal: Schema.optionalKey(Schema.Boolean),
});
type StoredConnection = Omit<typeof StoredConnection.Type, "expiresAt"> & {
  readonly expiresAt: DateTime.Utc;
};

const StoredDocument = Schema.fromJsonString(Schema.Array(StoredConnection));
const decodeStoredDocument = Schema.decodeUnknownOption(StoredDocument);
const encodeStoredDocument = Schema.encodeEffect(StoredDocument);
const decodeDocument = (text: string): ReadonlyArray<StoredConnection> =>
  Option.getOrElse(
    decodeStoredDocument(text),
    (): ReadonlyArray<typeof StoredConnection.Type> => [],
  ).flatMap((entry) => {
    const expiresAt = DateTime.make(entry.expiresAt);
    return Option.isSome(expiresAt) ? [{ ...entry, expiresAt: expiresAt.value }] : [];
  });
const encodeDocument = (entries: ReadonlyArray<StoredConnection>) =>
  encodeStoredDocument(
    entries.map((entry) => ({
      ...entry,
      expiresAt: DateTime.formatIso(entry.expiresAt),
    })),
  );
const encodeRevokeRequest = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ sessionId: Schema.String })),
);
const encodePairingTokenRequest = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ scopes: Schema.Array(Schema.String), label: Schema.String }),
  ),
);

export interface ClientConnectionEntry {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly source: "link" | "shared";
  readonly urls: ReadonlyArray<string>;
  readonly expiresAt: DateTime.Utc;
  readonly access?: AuthMcpClientAccess;
}

export class ClientConnections extends Context.Service<
  ClientConnections,
  {
    readonly list: Effect.Effect<ReadonlyArray<ClientConnectionSummary>, PeerLinkError>;
    readonly share: (input: ClientConnectionShareInput) => Effect.Effect<void, PeerLinkError>;
    readonly unshare: (
      input: ClientConnectionUnshareInput,
    ) => Effect.Effect<{ readonly removed: boolean }, PeerLinkError>;
    readonly pair: (
      input: ClientConnectionPairInput,
      client: {
        readonly sessionId: AuthSessionId;
        readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
      },
    ) => Effect.Effect<PeerLinkClientPairingResult, PeerLinkError>;
    /** The stored connection without probing its addresses. */
    readonly get: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<ClientConnectionEntry>, PeerLinkError>;
    /** An address that answers as the connection's environment, for the proxy. */
    readonly target: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<{ readonly url: string }, PeerLinkError>;
    /** A connection changed: shared, replaced, removed or refused. */
    readonly subscribeChanges: Effect.Effect<
      PubSub.Subscription<EnvironmentId>,
      never,
      Scope.Scope
    >;
  }
>()("kcode/peer/ClientConnections") {}

const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const clientPairing = yield* PeerClientPairing.PeerClientPairing;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const baseHttpClient = yield* HttpClient.HttpClient;
  const changesPubSub = yield* PubSub.unbounded<EnvironmentId>();
  const writes = yield* Semaphore.make(1);
  const disabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");
  const publishChange = (environmentId: EnvironmentId) =>
    PubSub.publish(changesPubSub, environmentId).pipe(Effect.asVoid);
  const httpClient = HttpClient.transform(baseHttpClient, (effect) =>
    effect.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" })),
  );

  const addressSafety = (origin: string): number => {
    const parsed = new URL(origin);
    if (parsed.protocol === "https:") return 0;
    if (isLocalLoopbackHost(parsed.hostname)) return 1;
    if (isTailnetHost(parsed.hostname)) return 2;
    return 3;
  };

  const storageFailure = (message: string, cause?: unknown) =>
    new PeerLinkError({
      reason: "storage",
      message,
      ...(cause === undefined ? {} : { cause }),
    });

  const readStored: Effect.Effect<ReadonlyArray<StoredConnection>, PeerLinkError> = secrets
    .get(CONNECTIONS_SECRET_NAME)
    .pipe(
      Effect.mapError((cause) =>
        storageFailure(
          "Shared connections could not be read here. The server log has details.",
          cause,
        ),
      ),
      Effect.map((stored) =>
        Option.match(stored, {
          onNone: (): ReadonlyArray<StoredConnection> => [],
          onSome: (bytes) => decodeDocument(new TextDecoder().decode(bytes)),
        }),
      ),
    );

  const writeStored = (entries: ReadonlyArray<StoredConnection>) =>
    encodeDocument(entries).pipe(
      Effect.mapError(() => storageFailure("Shared connections could not be saved here.")),
      Effect.flatMap((text) =>
        secrets
          .set(CONNECTIONS_SECRET_NAME, new TextEncoder().encode(text))
          .pipe(
            Effect.mapError((cause) =>
              storageFailure("Shared connections could not be saved here.", cause),
            ),
          ),
      ),
      Effect.asVoid,
    );

  const execute = (origin: string, request: HttpClientRequest.HttpClientRequest) =>
    httpClient.execute(request).pipe(
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.timeout(PeerLinks.probeTimeout(origin)),
    );

  const firstAnsweringUrl = Effect.fn("ClientConnections.firstAnsweringUrl")(function* (
    urls: ReadonlyArray<string>,
    environmentId: EnvironmentId,
  ) {
    if (urls.length === 0) return Option.none<string>();
    return yield* Effect.raceAll(
      urls.map((url) =>
        links.answersAs(url, environmentId).pipe(
          Effect.flatMap(Effect.fromOption),
          Effect.map(() => url),
        ),
      ),
    ).pipe(Effect.option);
  });

  const readSessionId = Effect.fn("ClientConnections.readSessionId")(
    function* (origin: string, token: string) {
      const response = yield* execute(
        origin,
        HttpClientRequest.get(`${origin}/api/auth/session`).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
        ),
      );
      if (response.status !== 200) {
        yield* response.text.pipe(Effect.ignore);
        return Option.none<AuthSessionId>();
      }
      const state = yield* HttpClientResponse.schemaBodyJson(AuthSessionState)(response);
      return state.authenticated && state.sessionId !== undefined
        ? Option.some(state.sessionId)
        : Option.none<AuthSessionId>();
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => Option.none<AuthSessionId>())),
  );

  const endSession = Effect.fn("ClientConnections.endSession")(
    function* (environmentId: EnvironmentId, urls: ReadonlyArray<string>, token: string) {
      const answered = yield* firstAnsweringUrl(urls, environmentId);
      if (Option.isNone(answered)) return;
      const origin = answered.value;
      const sessionId = yield* readSessionId(origin, token);
      if (Option.isNone(sessionId)) return;
      const body = yield* encodeRevokeRequest({ sessionId: sessionId.value }).pipe(Effect.orDie);
      const response = yield* execute(
        origin,
        HttpClientRequest.post(`${origin}/api/auth/clients/revoke`).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${token}`),
          HttpClientRequest.bodyText(body, "application/json"),
        ),
      );
      yield* response.text.pipe(Effect.ignore);
    },
    (effect) => effect.pipe(Effect.ignore({ log: false })),
  );

  const replaceStored = (environmentId: EnvironmentId, entry: StoredConnection) =>
    writes.withPermits(1)(
      Effect.gen(function* () {
        const stored = yield* readStored;
        const previous = stored.find((item) => item.environmentId === environmentId);
        const next = [...stored.filter((item) => item.environmentId !== environmentId), entry];
        yield* writeStored(next);
        return previous;
      }),
    );

  const removeSharedIfToken = (environmentId: EnvironmentId, token: string) =>
    writes.withPermits(1)(
      Effect.gen(function* () {
        const stored = yield* readStored;
        const existing = stored.find((item) => item.environmentId === environmentId);
        if (existing === undefined || existing.token !== token) return false;
        yield* writeStored(stored.filter((item) => item.environmentId !== environmentId));
        return true;
      }),
    );

  const toSharedEntry = (item: StoredConnection): ClientConnectionEntry => ({
    environmentId: item.environmentId,
    label: item.label,
    source: "shared",
    urls: item.urls,
    expiresAt: item.expiresAt,
  });

  const toLinkEntry = (link: PeerLink): ClientConnectionEntry => ({
    environmentId: link.environmentId,
    label: link.label,
    source: "link",
    urls: link.urls,
    expiresAt: link.expiresAt,
    access: link.access,
  });

  const get: ClientConnections["Service"]["get"] = Effect.fn("ClientConnections.get")(
    function* (environmentId) {
      const [linkOption, stored, now] = yield* Effect.all([
        links.get(environmentId),
        readStored,
        DateTime.now,
      ]);
      const link = Option.getOrUndefined(linkOption);
      const shared = stored.find((item) => item.environmentId === environmentId);
      if (
        link !== undefined &&
        link.access === "full-access" &&
        DateTime.isGreaterThan(link.expiresAt, now)
      ) {
        return Option.some(toLinkEntry(link));
      }
      if (shared !== undefined && DateTime.isGreaterThan(shared.expiresAt, now)) {
        return Option.some(toSharedEntry(shared));
      }
      if (link !== undefined) return Option.some(toLinkEntry(link));
      if (shared !== undefined) return Option.some(toSharedEntry(shared));
      return Option.none<ClientConnectionEntry>();
    },
  );

  const list: ClientConnections["Service"]["list"] = Effect.gen(function* () {
    const [storedLinks, storedShared, now] = yield* Effect.all([
      links.listStored,
      readStored,
      DateTime.now,
    ]);
    const activeLinks = storedLinks.filter(
      (link) => link.access === "full-access" && DateTime.isGreaterThan(link.expiresAt, now),
    );
    const linkIds = new Set(activeLinks.map((link) => link.environmentId));
    const activeShared = storedShared.filter(
      (item) => DateTime.isGreaterThan(item.expiresAt, now) && !linkIds.has(item.environmentId),
    );
    return [
      ...activeLinks.map((link): ClientConnectionSummary => ({
        environmentId: link.environmentId,
        label: link.label,
        source: "link",
        expiresAt: link.expiresAt,
      })),
      ...activeShared.map((item): ClientConnectionSummary => ({
        environmentId: item.environmentId,
        label: item.label,
        source: "shared",
        expiresAt: item.expiresAt,
        urls: item.urls,
        ...(item.desktopLocal === true ? { desktopLocal: true } : {}),
      })),
    ];
  }).pipe(Effect.withSpan("ClientConnections.list"));

  const redeem = Effect.fn("ClientConnections.redeem")(function* (
    origin: string,
    credential: string,
    label: string,
  ) {
    const request = HttpClientRequest.post(`${origin}/oauth/token`).pipe(
      HttpClientRequest.bodyUrlParams({
        grant_type: AuthTokenExchangeGrantType,
        subject_token: credential,
        subject_token_type: AuthEnvironmentBootstrapTokenType,
        requested_token_type: AuthAccessTokenType,
        client_label: label,
      }),
    );
    const sent = yield* execute(origin, request).pipe(
      Effect.map((response) => ({ _tag: "response" as const, response })),
      Effect.orElseSucceed(() => ({ _tag: "unreachable" as const })),
    );
    if (sent._tag === "unreachable") {
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: `${origin} did not answer while sharing this connection.`,
      });
    }
    const response = sent.response;
    if (response.status < 200 || response.status >= 300) {
      yield* response.text.pipe(Effect.ignore);
      if (response.status >= 400 && response.status < 500) {
        return yield* new PeerLinkError({
          reason: "pairing_rejected",
          message: "The shared credential was refused.",
        });
      }
      return yield* new PeerLinkError({
        reason: "unreachable",
        message: `${origin} answered HTTP ${response.status} while sharing this connection.`,
      });
    }
    const decoded = yield* HttpClientResponse.schemaBodyJson(AuthAccessTokenResult)(response).pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.orElseSucceed(() => ({ ok: false as const })),
    );
    if (!decoded.ok) {
      return yield* new PeerLinkError({
        reason: "incompatible",
        message: `${origin} answered the credential exchange in a shape this version cannot read.`,
      });
    }
    const now = yield* DateTime.now;
    return {
      token: decoded.value.access_token,
      expiresAt: DateTime.add(now, { seconds: decoded.value.expires_in }),
    };
  });

  const share: ClientConnections["Service"]["share"] = Effect.fn("ClientConnections.share")(
    function* (input) {
      const self = yield* environment.getDescriptor;
      if (input.environmentId === self.environmentId) {
        return yield* new PeerLinkError({
          reason: "self",
          message: "That environment is this one.",
        });
      }
      if (disabled !== undefined) {
        return yield* new PeerLinkError({ reason: "disabled", message: disabled });
      }
      const checked = yield* Effect.forEach(
        [...new Set(input.urls)],
        (raw) =>
          Effect.gen(function* () {
            const origin = yield* PeerLinks.peerOrigin(raw, true);
            const found = yield* links.answersAs(origin, input.environmentId);
            if (Option.isNone(found)) {
              return yield* new PeerLinkError({
                reason: "unreachable",
                message: `${origin} did not answer as ${input.label}.`,
              });
            }
            return origin;
          }).pipe(Effect.result),
        { concurrency: "unbounded" },
      );
      const origins = [
        ...new Set(checked.flatMap((result) => (Result.isSuccess(result) ? [result.success] : []))),
      ];
      if (origins.length === 0) {
        const failures = checked.flatMap((result) =>
          Result.isFailure(result) ? [result.failure] : [],
        );
        return yield* new PeerLinkError({
          reason: "unreachable",
          message:
            failures.map((failure) => failure.message).join(" ") ||
            `This environment could not reach ${input.label}.`,
        });
      }
      const safeOrigins = origins.filter((origin) => addressSafety(origin) < 3);
      const storedOrigins = safeOrigins.length > 0 ? safeOrigins : origins;
      const primary = storedOrigins.reduce((best, candidate) =>
        addressSafety(candidate) < addressSafety(best) ? candidate : best,
      );
      const redeemed = yield* redeem(primary, input.credential, `Web app · via ${self.label}`);
      const entry: StoredConnection = {
        environmentId: input.environmentId,
        label: input.label,
        urls: storedOrigins,
        token: redeemed.token,
        expiresAt: redeemed.expiresAt,
        ...(input.desktopLocal === true ? { desktopLocal: true } : {}),
      };
      const previous = yield* replaceStored(input.environmentId, entry).pipe(
        Effect.tapError(() => endSession(input.environmentId, origins, redeemed.token)),
      );
      yield* publishChange(input.environmentId);
      if (previous !== undefined) {
        yield* endSession(input.environmentId, previous.urls, previous.token);
      }
    },
  );

  const unshare: ClientConnections["Service"]["unshare"] = Effect.fn("ClientConnections.unshare")(
    function* (input) {
      const removed = yield* writes.withPermits(1)(
        Effect.gen(function* () {
          const stored = yield* readStored;
          const existing = stored.find((item) => item.environmentId === input.environmentId);
          if (existing === undefined) return Option.none<StoredConnection>();
          yield* writeStored(stored.filter((item) => item.environmentId !== input.environmentId));
          return Option.some(existing);
        }),
      );
      if (Option.isNone(removed)) return { removed: false };
      yield* publishChange(input.environmentId);
      yield* endSession(input.environmentId, removed.value.urls, removed.value.token);
      return { removed: true };
    },
  );

  const target: ClientConnections["Service"]["target"] = Effect.fn("ClientConnections.target")(
    function* (environmentId) {
      if (disabled !== undefined) {
        return yield* new PeerLinkError({ reason: "disabled", message: disabled });
      }
      const current = yield* get(environmentId);
      if (Option.isNone(current)) {
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: "This environment is not connected to that one.",
        });
      }
      const entry = current.value;
      const now = yield* DateTime.now;
      if (DateTime.isLessThanOrEqualTo(entry.expiresAt, now)) {
        return yield* new PeerLinkError({
          reason: "expired",
          message: `The connection to ${entry.label} expired.`,
        });
      }
      if (entry.source === "link") {
        if (entry.access !== "full-access") {
          return yield* new PeerLinkError({
            reason: "unknown_link",
            message: `The link to ${entry.label} is not a full-access link.`,
          });
        }
        const resolved = yield* links.resolve(environmentId);
        return { url: resolved.url };
      }
      const answered = yield* firstAnsweringUrl(entry.urls, environmentId);
      if (Option.isNone(answered)) {
        return yield* new PeerLinkError({
          reason: "unreachable",
          message: `${entry.label} did not answer at ${entry.urls.join(", ")}.`,
        });
      }
      return { url: answered.value };
    },
  );

  const labelOfClient = (sessionId: AuthSessionId) =>
    auth.listClientSessions(sessionId).pipe(
      Effect.map((sessions) =>
        EnvironmentAuth.clientSessionLabel(
          sessions.find((session) => session.sessionId === sessionId)?.client,
        ),
      ),
      Effect.orElseSucceed(() => "KCode client"),
    );

  const unsupported = (
    entry: {
      readonly environmentId: EnvironmentId;
      readonly label: string;
      readonly urls: ReadonlyArray<string>;
    },
    reason: Extract<PeerLinkClientPairingResult, { type: "unsupported" }>["reason"],
  ): PeerLinkClientPairingResult => ({
    type: "unsupported",
    environmentId: entry.environmentId,
    label: entry.label,
    urls: entry.urls,
    reason,
  });

  const pair: ClientConnections["Service"]["pair"] = Effect.fn("ClientConnections.pair")(
    function* (input, client) {
      if (disabled !== undefined) {
        return yield* new PeerLinkError({ reason: "disabled", message: disabled });
      }
      const now = yield* DateTime.now;
      const link = Option.getOrUndefined(yield* links.get(input.environmentId));
      if (
        link !== undefined &&
        link.access === "full-access" &&
        DateTime.isGreaterThan(link.expiresAt, now)
      ) {
        return yield* clientPairing.request(input, {
          sessionId: client.sessionId,
          scopes: client.scopes,
        });
      }
      const shared = (yield* readStored).find((item) => item.environmentId === input.environmentId);
      if (shared === undefined) {
        return yield* new PeerLinkError({
          reason: "unknown_link",
          message: "This environment has no connection to that one.",
        });
      }
      if (DateTime.isLessThanOrEqualTo(shared.expiresAt, now)) {
        return yield* new PeerLinkError({
          reason: "expired",
          message: `The shared connection to ${shared.label} expired. Share it again from the desktop app.`,
        });
      }
      const answered = yield* firstAnsweringUrl(shared.urls, input.environmentId);
      if (Option.isNone(answered)) return unsupported(shared, "unreachable");
      const origin = answered.value;
      const scopes = AuthStandardClientScopes.filter((scope) => client.scopes.includes(scope));
      if (scopes.length === 0) return unsupported(shared, "refused");
      const clientLabel = yield* labelOfClient(client.sessionId);
      const self = yield* environment.getDescriptor;
      const label = `${clientLabel} · via ${self.label}`;
      const body = yield* encodePairingTokenRequest({ scopes: [...scopes], label }).pipe(
        Effect.orDie,
      );
      const request = HttpClientRequest.post(`${origin}/api/auth/pairing-token`).pipe(
        HttpClientRequest.setHeader("authorization", `Bearer ${shared.token}`),
        HttpClientRequest.bodyText(body, "application/json"),
      );
      const sent = yield* execute(origin, request).pipe(
        Effect.map((response) => ({ _tag: "response" as const, response })),
        Effect.orElseSucceed(() => ({ _tag: "unreachable" as const })),
      );
      if (sent._tag === "unreachable") return unsupported(shared, "unreachable");
      const response = sent.response;
      if (response.status === 401) {
        yield* response.text.pipe(Effect.ignore);
        const removed = yield* removeSharedIfToken(input.environmentId, shared.token);
        if (removed) yield* publishChange(input.environmentId);
        return unsupported(shared, "refused");
      }
      if (response.status < 200 || response.status >= 300) {
        yield* response.text.pipe(Effect.ignore);
        if (response.status === 404) return unsupported(shared, "version");
        if (response.status >= 500) return unsupported(shared, "unreachable");
        return unsupported(shared, "refused");
      }
      const decoded = yield* HttpClientResponse.schemaBodyJson(AuthPairingCredentialResult)(
        response,
      ).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.orElseSucceed(() => ({ ok: false as const })),
      );
      if (!decoded.ok) return unsupported(shared, "version");
      return {
        type: "credential" as const,
        environmentId: input.environmentId,
        label: shared.label,
        urls: shared.urls,
        credential: decoded.value.credential,
        expiresAt: decoded.value.expiresAt,
      };
    },
  );

  return ClientConnections.of({
    list,
    share,
    unshare,
    pair,
    get,
    target,
    subscribeChanges: PubSub.subscribe(changesPubSub),
  });
});

export const layer = Layer.effect(ClientConnections, make);
