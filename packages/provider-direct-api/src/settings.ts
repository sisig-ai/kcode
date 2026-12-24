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
    maxSteps: TrimmedString.check(Schema.isPattern(MAX_STEPS_PATTERN)).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Max steps per turn",
        description: "Model calls KCode allows in one turn. Leave empty for 100.",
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
    order: ["baseUrl", "apiKey", "maxOutputTokens", "maxSteps"],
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
    maxSteps: TrimmedString.check(Schema.isPattern(MAX_STEPS_PATTERN)).pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Max steps per turn",
        description: "Model calls KCode allows in one turn. Leave empty for 100.",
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
    order: ["baseUrl", "apiKey", "authHeader", "maxOutputTokens", "maxSteps"],
  },
);
export type AnthropicCompatibleSettings = typeof AnthropicCompatibleSettings.Type;
