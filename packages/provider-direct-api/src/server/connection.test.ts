import { describe, expect, it } from "@effect/vitest";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { AnthropicCompatibleSettings, OpenAICompatibleSettings } from "../settings.ts";
import {
  directApiBaseUrlValid,
  directApiConnectionLabel,
  isDirectApiApiKeyUnresolved,
  parseDirectApiContextWindow,
  parseDirectApiMaxOutputTokens,
  parseDirectApiMaxSteps,
  resolveDirectApiConnection,
} from "./connection.ts";

const KEY = "fw_TESTKEY000000000000000000";
const decodeOpenAI = Schema.decodeSync(OpenAICompatibleSettings);
const decodeAnthropic = Schema.decodeSync(AnthropicCompatibleSettings);

describe("direct API connection", () => {
  it("maps OpenAI settings to a bearer connection and parsed limits", () => {
    const settings = decodeOpenAI({
      baseUrl: " https://api.test/v1 ",
      apiKey: KEY,
      maxSteps: "12",
      maxOutputTokens: "4096",
    });
    const connection = resolveDirectApiConnection("openai", settings, "My endpoint");
    expect(connection.protocol).toBe("openai");
    expect(connection.baseUrl).toBe("https://api.test/v1");
    expect(Redacted.value(connection.apiKey)).toBe(KEY);
    expect(connection.authHeader).toBe("bearer");
    expect(connection.label).toBe("My endpoint");
    expect(parseDirectApiMaxSteps(settings.maxSteps)).toBe(12);
    expect(parseDirectApiMaxOutputTokens(settings.maxOutputTokens)).toBe(4096);
  });

  it("maps Anthropic settings and honors the selected auth header", () => {
    const settings = decodeAnthropic({
      baseUrl: "https://api.test/inference",
      apiKey: KEY,
    });
    const connection = resolveDirectApiConnection("anthropic", settings, undefined);
    expect(connection.protocol).toBe("anthropic");
    expect(connection.authHeader).toBe("x-api-key");
    expect(connection.label).toBe("api.test");

    const bearer = resolveDirectApiConnection(
      "anthropic",
      decodeAnthropic({ apiKey: KEY, authHeader: "bearer" }),
      undefined,
    );
    expect(bearer.authHeader).toBe("bearer");
  });

  it("uses host, port, and provider fallbacks for the connection label", () => {
    expect(directApiConnectionLabel(undefined, "https://api.test:8443/v1")).toBe("api.test:8443");
    expect(directApiConnectionLabel("  ", "https://api.test/v1")).toBe("api.test");
    expect(directApiConnectionLabel(undefined, "not a url")).toBe("this provider");
  });

  it("uses defaults for empty limits and rejects malformed ones", () => {
    expect(parseDirectApiMaxSteps("")).toBe(250);
    expect(parseDirectApiMaxSteps("10000")).toBe(250);
    expect(parseDirectApiMaxOutputTokens("")).toBeUndefined();
    expect(parseDirectApiMaxOutputTokens("0")).toBeUndefined();
  });

  it("parses context windows and maps the OpenAI responses API mode", () => {
    expect(parseDirectApiContextWindow("")).toBeUndefined();
    expect(parseDirectApiContextWindow("999")).toBeUndefined();
    expect(parseDirectApiContextWindow("1000")).toBe(1000);
    expect(parseDirectApiContextWindow(" 128000 ")).toBe(128000);
    expect(parseDirectApiContextWindow("9999999")).toBe(9999999);
    expect(parseDirectApiContextWindow("10000000")).toBeUndefined();
    expect(parseDirectApiContextWindow("0")).toBeUndefined();

    const chat = resolveDirectApiConnection(
      "openai",
      decodeOpenAI({ baseUrl: "https://api.test/v1" }),
      undefined,
    );
    expect(chat.protocol).toBe("openai");
    const responses = resolveDirectApiConnection(
      "openai",
      decodeOpenAI({ baseUrl: "https://api.test/v1", apiMode: "responses" }),
      undefined,
    );
    expect(responses.protocol).toBe("openai-responses");
    expect(responses.authHeader).toBe("bearer");
    const anthropicBase = decodeAnthropic({ baseUrl: "https://api.test" });
    const anthropic = resolveDirectApiConnection(
      "anthropic",
      { ...anthropicBase, apiMode: "responses" },
      undefined,
    );
    expect(anthropic.protocol).toBe("anthropic");
  });

  it("defaults new settings fields when decoding old settings", () => {
    const openai = decodeOpenAI({ baseUrl: "https://api.test/v1" });
    expect(openai.apiMode).toBe("chat");
    expect(openai.contextWindow).toBe("");
    const anthropic = decodeAnthropic({ baseUrl: "https://api.test" });
    expect(anthropic.contextWindow).toBe("");
  });

  it("treats an unresolved secret reference as a missing key", () => {
    const settings = decodeOpenAI({
      baseUrl: "https://api.test/v1",
      apiKey: { provider: "vault", reference: "op://private/key" },
    });
    expect(isDirectApiApiKeyUnresolved(settings.apiKey)).toBe(true);
    const connection = resolveDirectApiConnection("openai", settings, undefined);
    expect(Redacted.value(connection.apiKey)).toBe("");
  });

  it("accepts only http and https base URLs", () => {
    expect(directApiBaseUrlValid("https://api.test/v1")).toBe(true);
    expect(directApiBaseUrlValid("http://localhost:8080")).toBe(true);
    expect(directApiBaseUrlValid("")).toBe(false);
    expect(directApiBaseUrlValid("ftp://api.test")).toBe(false);
    expect(directApiBaseUrlValid("not a url")).toBe(false);
  });
});
