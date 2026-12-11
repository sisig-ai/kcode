import { AuthSessionId } from "@kcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { RemoteEnvironmentAuthUndeclaredStatusError } from "../rpc/http.ts";
import {
  applyAuthAccessStreamEvent,
  EMPTY_AUTH_ACCESS_SNAPSHOT,
  isPermanentPairingCodeUnsupported,
} from "./auth.ts";

describe("isPermanentPairingCodeUnsupported", () => {
  it("treats only a 404 as an older server without the route", () => {
    expect(
      isPermanentPairingCodeUnsupported(
        new RemoteEnvironmentAuthUndeclaredStatusError({
          status: 404,
          requestUrl: "http://127.0.0.1/api/auth/permanent-pairing-code",
        }),
      ),
    ).toBe(true);
    expect(
      isPermanentPairingCodeUnsupported(
        new RemoteEnvironmentAuthUndeclaredStatusError({
          status: 500,
          requestUrl: "http://127.0.0.1/api/auth/permanent-pairing-code",
        }),
      ),
    ).toBe(false);
    expect(isPermanentPairingCodeUnsupported({ _tag: "EnvironmentResourceNotFoundError" })).toBe(
      true,
    );
    expect(isPermanentPairingCodeUnsupported(new Error("failed"))).toBe(false);
  });
});

describe("applyAuthAccessStreamEvent", () => {
  it("accumulates rapid pairing-link and client updates into one snapshot", () => {
    const pairingLink = {
      id: "pairing-link",
      scopes: ["orchestration:read"],
      subject: "subject",
      label: "Phone",
      createdAt: DateTime.makeUnsafe("2036-04-07T00:00:00.000Z"),
      expiresAt: DateTime.makeUnsafe("2036-04-07T00:05:00.000Z"),
    } as const;
    const clientSession = {
      sessionId: AuthSessionId.make("session-client"),
      subject: "subject",
      scopes: ["orchestration:read"],
      method: "browser-session-cookie",
      client: {
        label: "Phone",
        deviceType: "mobile",
      },
      issuedAt: DateTime.makeUnsafe("2036-04-07T00:00:00.000Z"),
      expiresAt: DateTime.makeUnsafe("2036-05-07T00:00:00.000Z"),
      lastConnectedAt: null,
      connected: true,
      current: false,
    } as const;

    const withPairingLink = applyAuthAccessStreamEvent(EMPTY_AUTH_ACCESS_SNAPSHOT, {
      version: 1,
      revision: 1,
      type: "pairingLinkUpserted",
      payload: pairingLink,
    });
    const withClient = applyAuthAccessStreamEvent(withPairingLink, {
      version: 1,
      revision: 2,
      type: "clientUpserted",
      payload: clientSession,
    });

    expect(withClient).toEqual({
      pairingLinks: [pairingLink],
      clientSessions: [clientSession],
    });
  });
});
