import { type ManagedPolicyDocument } from "@kcode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

const layerServerConfig = (
  overrides?: Partial<Pick<ServerConfig.ServerConfig["Service"], "desktopBootstrapToken">>,
) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "kcode-auth-control-plane-test-",
      }),
    ),
  );

const layerEnvironmentAuth = (
  overrides?: Partial<Pick<ServerConfig.ServerConfig["Service"], "desktopBootstrapToken">>,
  policy?: ManagedPolicyDocument,
) =>
  EnvironmentAuth.layer.pipe(
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(layerServerConfig(overrides)),
  );

const permanentCodeOff: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Example Corp",
  limits: { permanentPairingCode: false },
};

const requestMetadata = {
  deviceType: "desktop" as const,
  os: "macOS",
  browser: "Chrome",
};

const lanPeer = { remoteAddress: "192.168.1.20", headers: {} };

const desktopAndLocalOnly: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Example Corp",
  limits: { clients: ["desktop", "local-browser"] },
};

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "EnvironmentAuth administrative operations",
  (it) => {
    it.effect("refuses pairing links when the policy does not allow remote clients", () =>
      Effect.gen(function* () {
        const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;

        const error = yield* environmentAuth.issuePairingCredential().pipe(Effect.flip);
        const startup = yield* environmentAuth.issueStartupPairingCredential();

        assert.equal(
          error.message,
          "Example Corp's policy does not allow remote clients, so this server cannot create pairing links.",
        );
        assert.isAbove(startup.credential.length, 0);
      }).pipe(Effect.provide(layerEnvironmentAuth(undefined, desktopAndLocalOnly))),
    );

    it.effect("revokes link-paired clients on startup under a policy without remote clients", () =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const pairingLinks = yield* PairingGrantStore.PairingGrantStore;
        const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const phone = yield* sessions.issue({ subject: "one-time-token" });
        const bot = yield* sessions.issue({ subject: "cli-issued-session" });
        const startup = (ipAddress: string) =>
          sessions.issue({
            subject: EnvironmentAuth.INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
            client: { deviceType: "unknown", ipAddress },
          });
        const startupPhone = yield* startup("192.168.1.20");
        const startupBrowser = yield* startup("127.0.0.1");
        yield* environmentAuth.createPairingLink({ subject: "one-time-token" });
        yield* environmentAuth.issuePairingCredential({ access: "auto" });

        yield* EnvironmentAuth.make.pipe(
          Effect.provide(
            Layer.merge(ManagedPolicy.layerTest(desktopAndLocalOnly), layerServerConfig()),
          ),
        );

        const remaining = (yield* sessions.listActive()).map((session) => session.sessionId);
        assert.notInclude(remaining, phone.sessionId);
        assert.notInclude(remaining, startupPhone.sessionId);
        assert.include(remaining, startupBrowser.sessionId);
        assert.include(remaining, bot.sessionId);
        assert.lengthOf(yield* pairingLinks.listActive(), 0);
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("revokes only KCode Connect clients when the policy keeps remote clients", () =>
      Effect.gen(function* () {
        const sessions = yield* SessionStore.SessionStore;
        const phone = yield* sessions.issue({ subject: "one-time-token" });
        const connect = yield* sessions.issue({ subject: "cloud-connect" });

        yield* EnvironmentAuth.make.pipe(
          Effect.provide(
            Layer.merge(
              ManagedPolicy.layerTest({
                schemaVersion: 1,
                organization: "Example Corp",
                limits: { connect: false },
              }),
              layerServerConfig(),
            ),
          ),
        );

        const remaining = (yield* sessions.listActive()).map((session) => session.sessionId);
        assert.include(remaining, phone.sessionId);
        assert.notInclude(remaining, connect.sessionId);
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("creates, lists, and revokes client pairing links", () =>
      Effect.gen(function* () {
        const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;

        const created = yield* environmentAuth.createPairingLink({
          scopes: ["orchestration:read"],
          subject: "one-time-token",
          label: "CI phone",
        });
        // An app approval code is never listed.
        yield* environmentAuth.issuePairingCredential({ access: "auto" });
        const listedBeforeRevoke = yield* environmentAuth.listPairingLinks();
        const revoked = yield* environmentAuth.revokePairingLink(created.id);
        const listedAfterRevoke = yield* environmentAuth.listPairingLinks();

        expect(created.scopes).toEqual(["orchestration:read"]);
        expect(created.credential.length).toBeGreaterThan(0);
        expect(listedBeforeRevoke).toHaveLength(1);
        expect(listedBeforeRevoke[0]?.id).toBe(created.id);
        expect(listedBeforeRevoke[0]?.label).toBe("CI phone");
        expect(listedBeforeRevoke[0]).not.toHaveProperty("credential");
        expect(revoked).toBe(true);
        expect(listedAfterRevoke).toHaveLength(0);
      }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect("refuses the permanent pairing code when the policy turns it off", () =>
      Effect.gen(function* () {
        const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const grants = yield* PairingGrantStore.PairingGrantStore;
        // Minted straight in the store, as a code from before the policy could be.
        const rotated = yield* grants.rotatePermanentCode();

        expect(yield* environmentAuth.getPermanentPairingCode()).toEqual({ code: null });
        expect((yield* environmentAuth.rotatePermanentPairingCode().pipe(Effect.flip))._tag).toBe(
          "ManagedPolicyRefusedError",
        );
        expect((yield* environmentAuth.revealPermanentPairingCode().pipe(Effect.flip))._tag).toBe(
          "ManagedPolicyRefusedError",
        );
        const browser = yield* environmentAuth
          .createBrowserSession(rotated.credential, requestMetadata, undefined, lanPeer)
          .pipe(Effect.flip);
        expect(browser._tag).toBe("ServerAuthInvalidCredentialError");
        const exchanged = yield* environmentAuth
          .exchangeBootstrapCredentialForAccessToken(
            rotated.credential,
            undefined,
            requestMetadata,
            {
              peer: lanPeer,
            },
          )
          .pipe(Effect.flip);
        expect(exchanged._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(layerEnvironmentAuth(undefined, permanentCodeOff))),
    );

    it.effect(
      "revokes the permanent code on startup when the policy turns it off, keeping sessions",
      () =>
        Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          const secrets = yield* ServerSecretStore.ServerSecretStore;
          const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const rotated = yield* environmentAuth.rotatePermanentPairingCode();
          const minted = yield* environmentAuth.createBrowserSession(
            rotated.credential,
            requestMetadata,
            undefined,
            lanPeer,
          );

          const refused = yield* EnvironmentAuth.make.pipe(
            Effect.provide(
              Layer.merge(ManagedPolicy.layerTest(permanentCodeOff), layerServerConfig()),
            ),
          );
          expect(yield* refused.getPermanentPairingCode()).toEqual({ code: null });
          // The minted session stays while remote clients are still allowed.
          expect((yield* sessions.verify(minted.sessionToken)).subject).toBe(
            "permanent-pairing-code",
          );

          const reopened = yield* EnvironmentAuth.make.pipe(
            Effect.provide(Layer.merge(ManagedPolicy.layerTest(), layerServerConfig())),
          );
          expect(yield* reopened.getPermanentPairingCode()).toEqual({ code: null });
          expect(yield* reopened.revealPermanentPairingCode()).toEqual({ code: null });
          expect(yield* secrets.get(PairingGrantStore.PERMANENT_PAIRING_CODE_SECRET_NAME)).toEqual(
            Option.none(),
          );
          expect((yield* sessions.verify(minted.sessionToken)).subject).toBe(
            "permanent-pairing-code",
          );
        }).pipe(Effect.provide(layerEnvironmentAuth())),
    );

    it.effect(
      "revokes permanent-code sessions on startup when the policy leaves out remote clients",
      () =>
        Effect.gen(function* () {
          const sessions = yield* SessionStore.SessionStore;
          const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
          const rotated = yield* environmentAuth.rotatePermanentPairingCode();
          const minted = yield* environmentAuth.createBrowserSession(
            rotated.credential,
            requestMetadata,
            undefined,
            lanPeer,
          );

          const refused = yield* EnvironmentAuth.make.pipe(
            Effect.provide(
              Layer.merge(ManagedPolicy.layerTest(desktopAndLocalOnly), layerServerConfig()),
            ),
          );
          expect(yield* refused.getPermanentPairingCode()).toEqual({ code: null });
          expect((yield* sessions.verify(minted.sessionToken).pipe(Effect.flip))._tag).toBe(
            "SessionTokenRevokedError",
          );
        }).pipe(Effect.provide(layerEnvironmentAuth())),
    );
  },
);
