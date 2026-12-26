// Shared with the client settings form; keep schema code browser-safe.
import {
  CustomModelSetting,
  makeProviderSettingsSchema,
  secretSetting,
  SettingsSecretValue,
  TrimmedString,
  type ProviderSettingsFormOption,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const MAX_OUTPUT_TOKENS_PATTERN = /^(?:|[1-9]\d{0,6})$/;
const MAX_STEPS_PATTERN = /^(?:|[1-9]\d{0,3})$/;
const CONTEXT_WINDOW_PATTERN = /^(?:|[1-9]\d{3,6})$/;

const OPENAI_API_MODES = [
  { value: "chat", label: "Chat Completions" },
  { value: "responses", label: "Responses API" },
] as const satisfies ReadonlyArray<ProviderSettingsFormOption>;

const OpenAIApiMode = Schema.Literals(OPENAI_API_MODES.map((option) => option.value));

const ANTHROPIC_AUTH_HEADERS = [
  { value: "x-api-key", label: "x-api-key header" },
  { value: "bearer", label: "Authorization: Bearer" },
] as const satisfies ReadonlyArray<ProviderSettingsFormOption>;

const AnthropicAuthHeader = Schema.Literals(ANTHROPIC_AUTH_HEADERS.map((option) => option.value));

export const OpenAICompatibleSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    baseUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Base URL",
        providerSettingsForm: {
          placeholder: "https://api.example.com/v1",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    apiKey: SettingsSecretValue.pipe(
      secretSetting,
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "API key",
        description: "Stored separately on the host.",
        providerSettingsForm: {
          control: "password",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    maxOutputTokens: TrimmedString.check(Schema.isPattern(MAX_OUTPUT_TOKENS_PATTERN)).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Max output tokens",
        description: "Leave empty to use the endpoint's default.",
        providerSettingsForm: {
          clearWhenEmpty: "omit",
        },
      }),
    ),
    contextWindow: TrimmedString.check(Schema.isPattern(CONTEXT_WINDOW_PATTERN)).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Context window (tokens)",
        description:
          "KCode compacts the conversation at 80% of this. Leave empty to use what the endpoint reports, or 128,000.",
        providerSettingsForm: {
          clearWhenEmpty: "omit",
        },
      }),
    ),
    maxSteps: TrimmedString.check(Schema.isPattern(MAX_STEPS_PATTERN)).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Max steps per turn",
        description: "Model calls KCode allows in one turn. Leave empty for 250.",
        providerSettingsForm: {
          clearWhenEmpty: "omit",
        },
      }),
    ),
    apiMode: OpenAIApiMode.pipe(
      Schema.withDecodingDefault(Effect.succeed("chat" as const)),
      Schema.annotateKey({
        title: "API",
        providerSettingsForm: {
          control: "select",
          options: OPENAI_API_MODES,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["baseUrl", "apiKey", "apiMode", "maxOutputTokens", "contextWindow", "maxSteps"],
  },
);
export type OpenAICompatibleSettings = typeof OpenAICompatibleSettings.Type;

export const AnthropicCompatibleSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    baseUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Base URL",
        providerSettingsForm: {
          placeholder: "https://api.example.com",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    apiKey: SettingsSecretValue.pipe(
      secretSetting,
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "API key",
        description: "Stored separately on the host.",
        providerSettingsForm: {
          control: "password",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    authHeader: AnthropicAuthHeader.pipe(
      Schema.withDecodingDefault(Effect.succeed("x-api-key" as const)),
      Schema.annotateKey({
        title: "Authentication header",
        providerSettingsForm: {
          control: "select",
          options: ANTHROPIC_AUTH_HEADERS,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    maxOutputTokens: TrimmedString.check(Schema.isPattern(MAX_OUTPUT_TOKENS_PATTERN)).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Max output tokens",
        description: "Leave empty for 32,000.",
        providerSettingsForm: {
          clearWhenEmpty: "omit",
        },
      }),
    ),
    contextWindow: TrimmedString.check(Schema.isPattern(CONTEXT_WINDOW_PATTERN)).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Context window (tokens)",
        description:
          "KCode compacts the conversation at 80% of this. Leave empty to use what the endpoint reports, or 128,000.",
        providerSettingsForm: {
          clearWhenEmpty: "omit",
        },
      }),
    ),
    maxSteps: TrimmedString.check(Schema.isPattern(MAX_STEPS_PATTERN)).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Max steps per turn",
        description: "Model calls KCode allows in one turn. Leave empty for 250.",
        providerSettingsForm: {
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["baseUrl", "apiKey", "authHeader", "maxOutputTokens", "contextWindow", "maxSteps"],
  },
);
export type AnthropicCompatibleSettings = typeof AnthropicCompatibleSettings.Type;
