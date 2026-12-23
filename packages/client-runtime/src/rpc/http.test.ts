import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { makeEnvironmentHttpApiGroupClient, makeEnvironmentHttpApiUrlBuilder } from "./http.ts";

const recordingClient = (requested: Array<string>) =>
  HttpClient.make((request, url) => {
    requested.push(url.toString());
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })));
  });

const metadataClient = (httpClient: HttpClient.HttpClient, httpBaseUrl: string) =>
  makeEnvironmentHttpApiGroupClient(httpBaseUrl, "metadata").pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

describe("environment HTTP API clients", () => {
  it.effect("are reused per HTTP client and origin, and send through their own", () =>
    Effect.gen(function* () {
      const toFirst: Array<string> = [];
      const toSecond: Array<string> = [];
      const first = recordingClient(toFirst);
      const second = recordingClient(toSecond);

      const client = yield* metadataClient(first, "https://a.test/");
      expect(yield* metadataClient(first, "https://a.test/")).toBe(client);
      expect(yield* metadataClient(first, "https://a.test/base/")).not.toBe(client);

      yield* Effect.ignore((yield* metadataClient(first, "https://b.test/")).descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      yield* Effect.ignore(
        (yield* metadataClient(first, "https://a.test/api/links/proxy/b")).descriptor(),
      );
      expect(toFirst).toEqual([
        "https://b.test/.well-known/kcode/environment",
        "https://a.test/api/links/proxy/b/.well-known/kcode/environment",
      ]);
      expect(toSecond).toEqual(["https://a.test/.well-known/kcode/environment"]);

      expect(makeEnvironmentHttpApiUrlBuilder("https://a.test/x")).not.toBe(
        makeEnvironmentHttpApiUrlBuilder("https://a.test/"),
      );
      expect(makeEnvironmentHttpApiUrlBuilder("https://b.test/").metadata.descriptor()).toBe(
        "https://b.test/.well-known/kcode/environment",
      );
      expect(
        makeEnvironmentHttpApiUrlBuilder("https://b.test/api/links/proxy/b").metadata.descriptor(),
      ).toBe("https://b.test/api/links/proxy/b/.well-known/kcode/environment");
    }),
  );
});
