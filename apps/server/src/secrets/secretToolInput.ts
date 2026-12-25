import type { OrchestrationV2TurnItem } from "@kcode/contracts";
import { resolveKCodeMcpToolId } from "@kcode/shared/kcodeMcpToolPresentation";

const REDACTED = "[REDACTED]";
const MAX_DEPTH = 64;
const REDACTED_TYPES = new Set(["number", "boolean", "bigint"]);
type SensitiveToolName = "maestro_provider_update" | "maestro_settings_update" | "request_secret";
const SENSITIVE_TOOLS: ReadonlySet<string> = new Set(
  "maestro_provider_update maestro_settings_update request_secret".split(" "),
);
const PRIMARY_NAME_FIELDS = ["name", "tool", "toolName", "tool_name", "ToolName"] as const;
const ARG_FIELDS = new Set("input arguments args rawInput raw_input params Arguments".split(" "));
const SENSITIVE_KEY_SOURCE =
  "api_?key|access_?key|token|password|secret|credentials?|authorization";
const SENSITIVE_KEY_PATTERN = new RegExp(`(?:${SENSITIVE_KEY_SOURCE})$`, "i");
const SECRET_ENV_NAME_PATTERN = /(?:key|token|secret|password|credentials?)$/i;
const TOOL_MENTION = /maestro_provider_update|maestro_settings_update|request_secret/i;
const SENSITIVE_STRING_HINT = new RegExp(`${SENSITIVE_KEY_SOURCE}|${TOOL_MENTION.source}`, "i");
const REQUEST_SECRET_MENTION = /request_secret/i;
const TEXT_KEY = String.raw`(?:[A-Za-z0-9_.-]{0,64}(?:api_?key|access_?key|_key|token|secret|password|credentials?|authorization))`;
const QUOTED_VALUE_SOURCE =
  String.raw`"(?<dq>(?:[^"\\]|\\.)*)"|'(?<sq>(?:[^'\\]|\\.)*)'|\x60(?<bq>(?:[^\x60\\]|\\.)*)\x60|` +
  String.raw`\\"(?<edq>(?:\\\\|[^\\])*?)\\"|\\'(?<esq>(?:\\\\|[^\\])*?)\\'|\\\x60(?<ebq>(?:\\\\|[^\x60\\])*?)\\\x60`;
const buildTextRule = (includeValue: boolean): RegExp => {
  const key = includeValue ? `(?:${TEXT_KEY}|value)` : TEXT_KEY;
  const keyPrefix = String.raw`(?<![A-Za-z0-9_])(?:\\?["'\x60])?${key}(?:\\?["'\x60])?\s*[:=]\s*`;
  return new RegExp(String.raw`(?<prefix>${keyPrefix})(?:${QUOTED_VALUE_SOURCE})`, "gi");
};
const TEXT_RULE = buildTextRule(false);
const REQUEST_SECRET_TEXT_RULE = buildTextRule(true);
const SECRET_TOKEN_SHAPES =
  /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|fw_[A-Za-z0-9_-]{16,}|gh[a-z]*_[A-Za-z0-9_]{16,})\b/g;
const QUOTE_GROUPS = ["dq", "sq", "bq", "edq", "esq", "ebq"] as const;
type UnknownRecord = Record<string, unknown>;
type WalkMode = "plain" | "replace" | "all" | "env" | "settings";
type ScrubOutcome = { readonly value: unknown; readonly changed: boolean };
type WalkContext = {
  readonly secrets: Set<string>;
  readonly bare: boolean;
  ordered: ReadonlyArray<string> | null;
  failClosed: boolean;
};
const makeContext = (bare: boolean): WalkContext => ({
  secrets: new Set<string>(),
  bare,
  ordered: null,
  failClosed: bare,
});
const unchanged = (value: unknown): ScrubOutcome => ({ value, changed: false });
const changed = (value: unknown): ScrubOutcome => ({ value, changed: true });
const redacted = (): ScrubOutcome => changed(REDACTED);
const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const parseJson = (value: string): unknown => {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
};
const isSecretReference = (value: unknown): boolean => {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 1 && (keys[0] === "secretRef" || keys[0] === "file")) return true;
  return typeof value["provider"] === "string" && typeof value["reference"] === "string";
};
const addSecret = (ctx: WalkContext, value: unknown) => {
  if (typeof value === "string" && value.length >= 8 && value !== REDACTED) ctx.secrets.add(value);
};
function resolveTrackedToolName(toolName: string | null | undefined): SensitiveToolName | null {
  if (toolName == null) return null;
  const label = toolName.replace(/^(?:run(?:ning)?|mcp tool)\s+|\?$/gi, "").trim();
  const id = resolveKCodeMcpToolId(label);
  return id !== null && SENSITIVE_TOOLS.has(id) ? (id as SensitiveToolName) : null;
}
function resolveRecordTool(record: UnknownRecord): SensitiveToolName | null {
  for (const field of [...PRIMARY_NAME_FIELDS, "title"] as const) {
    const candidate = record[field];
    const resolved = typeof candidate === "string" ? resolveTrackedToolName(candidate) : null;
    if (resolved !== null) return resolved;
  }
  return null;
}
const replaceSecret = (value: string, secrets: ReadonlyArray<string>): string => {
  let next = value;
  for (const secret of secrets) {
    if (next.includes(secret)) next = next.split(secret).join(REDACTED);
  }
  return next;
};
function scrubTextMatches(text: string, ctx: WalkContext): string {
  const rule = REQUEST_SECRET_MENTION.test(text) ? REQUEST_SECRET_TEXT_RULE : TEXT_RULE;
  let next = text.replace(rule, (match, ...args: unknown[]) => {
    const groups = args.at(-1) as Record<string, string | undefined>;
    const group = QUOTE_GROUPS.find((name) => groups[name] !== undefined);
    const literal = group === undefined ? undefined : groups[group];
    if (group === undefined || literal === undefined) return match;
    if (literal !== REDACTED) addSecret(ctx, literal);
    const escaped = group.startsWith("e");
    const kind = escaped ? group[1] : group[0];
    const delimiter = (escaped ? "\\" : "") + (kind === "d" ? '"' : kind === "s" ? "'" : "`");
    return `${groups.prefix ?? ""}${delimiter}${REDACTED}${delimiter}`;
  });
  next = next.replace(SECRET_TOKEN_SHAPES, (token) => {
    addSecret(ctx, token);
    return REDACTED;
  });
  return next;
}
function scrubDirectText(text: string, ctx: WalkContext): string {
  if (!TOOL_MENTION.test(text)) return text;
  const first = text.trimStart()[0];
  if ((first === "{" || first === "[") && parseJson(text) !== undefined) return text;
  return scrubTextMatches(text, ctx);
}
const scrubIfString = <T>(value: T, ctx: WalkContext): T =>
  (typeof value === "string" ? scrubDirectText(value, ctx) : value) as T;
function copyOnWrite(
  value: Array<unknown> | UnknownRecord,
  visit: (key: string, child: unknown) => ScrubOutcome,
): ScrubOutcome {
  if (Array.isArray(value)) {
    let next: Array<unknown> | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const scrubbed = visit(String(index), value[index]);
      if (scrubbed.changed) (next ??= value.slice())[index] = scrubbed.value;
    }
    return next === undefined ? unchanged(value) : changed(next);
  }
  let next: UnknownRecord | undefined;
  for (const key of Object.keys(value)) {
    const scrubbed = visit(key, value[key]);
    if (scrubbed.changed) (next ??= { ...value })[key] = scrubbed.value;
  }
  return next === undefined ? unchanged(value) : changed(next);
}
function walkEnv(
  value: unknown,
  ctx: WalkContext,
  depth: number,
  entry = false,
  force = false,
): ScrubOutcome {
  if (depth > MAX_DEPTH) return ctx.failClosed ? redacted() : unchanged(value);
  if (entry) {
    if (!isRecord(value)) return force ? walk(value, ctx, depth, "all") : unchanged(value);
    const name = value["name"];
    const sensitive =
      force ||
      value["sensitive"] === true ||
      (typeof name === "string" && SECRET_ENV_NAME_PATTERN.test(name));
    return copyOnWrite(value, (key, child) =>
      key === "name"
        ? unchanged(child)
        : key === "value" && sensitive
          ? walk(child, ctx, depth + 1, "all")
          : walk(child, ctx, depth + 1, "settings"),
    );
  }
  if (value === null || value === undefined || isSecretReference(value)) return unchanged(value);
  if (Array.isArray(value)) {
    return copyOnWrite(value, (_key, item) => walkEnv(item, ctx, depth + 1, true));
  }
  if (!isRecord(value)) return unchanged(value);
  return copyOnWrite(value, (key, item) => {
    const sensitive =
      SECRET_ENV_NAME_PATTERN.test(key) || (isRecord(item) && item["sensitive"] === true);
    return sensitive || isRecord(item)
      ? walkEnv(item, ctx, depth + 1, true, sensitive)
      : walk(item, ctx, depth + 1, "settings");
  });
}
function replaceSecrets(value: unknown, ctx: WalkContext): unknown {
  if (ctx.secrets.size === 0) return value;
  ctx.ordered = [...ctx.secrets].sort((a, b) => b.length - a.length);
  return walk(value, ctx, 0, "replace").value;
}
function applyToolRule(
  tool: SensitiveToolName,
  value: unknown,
  ctx: WalkContext,
  depth: number,
): ScrubOutcome {
  if (depth > MAX_DEPTH) return redacted();
  const record = typeof value === "string" ? parseJson(value) : value;
  if (!isRecord(record)) {
    if (typeof value !== "string") return unchanged(value);
    if (!TOOL_MENTION.test(value)) {
      addSecret(ctx, value);
      return redacted();
    }
    const next = scrubTextMatches(value, ctx);
    return next === value ? unchanged(value) : changed(next);
  }
  const fromString = typeof value === "string";
  const previous = ctx.failClosed;
  ctx.failClosed = true;
  try {
    let scrubbed: ScrubOutcome;
    if (resolveRecordTool(record) !== null) scrubbed = walk(record, ctx, depth + 1, "plain");
    else if (tool === "maestro_settings_update")
      scrubbed = walk(record, ctx, depth + 1, "settings");
    else if (tool === "request_secret") {
      if (!Object.hasOwn(record, "value")) return unchanged(value);
      const field = walk(record["value"], ctx, depth + 1, "all");
      scrubbed = field.changed ? changed({ ...record, value: field.value }) : unchanged(record);
    } else
      scrubbed = copyOnWrite(record, (key, child) =>
        key === "apiKey"
          ? walk(child, ctx, depth + 1, "all")
          : key === "environment"
            ? walk(child, ctx, depth + 1, "env")
            : walk(child, ctx, depth + 1, "plain"),
      );
    if (!scrubbed.changed) return unchanged(value);
    return changed(fromString ? JSON.stringify(scrubbed.value) : scrubbed.value);
  } finally {
    ctx.failClosed = previous;
  }
}
function walkPlainString(value: string, ctx: WalkContext, depth: number): ScrubOutcome {
  const first = value.trimStart()[0];
  if ((first === "{" || first === "[") && SENSITIVE_STRING_HINT.test(value)) {
    const parsed = parseJson(value);
    if (parsed !== undefined) {
      const scrubbed = walk(parsed, ctx, depth + 1, "plain");
      return scrubbed.changed ? changed(JSON.stringify(scrubbed.value)) : unchanged(value);
    }
  }
  const next = scrubDirectText(value, ctx);
  return next === value ? unchanged(value) : changed(next);
}
function walk(
  value: unknown,
  ctx: WalkContext,
  depth: number,
  mode: WalkMode = "plain",
): ScrubOutcome {
  if (depth > MAX_DEPTH) return ctx.failClosed ? redacted() : unchanged(value);
  if (value == null) return unchanged(value);
  if (mode !== "plain" && isSecretReference(value)) return unchanged(value);
  const nextDepth = depth + 1;
  if (typeof value === "string") {
    if (mode === "all" || mode === "env") {
      addSecret(ctx, value);
      return redacted();
    }
    if (mode === "replace") {
      const secrets = ctx.ordered;
      if (!secrets?.length) return unchanged(value);
      const next = replaceSecret(value, secrets);
      return next === value ? unchanged(value) : changed(next);
    }
    return mode === "plain" ? walkPlainString(value, ctx, depth) : unchanged(value);
  }
  if (typeof value !== "object") {
    return mode === "all" && REDACTED_TYPES.has(typeof value) ? redacted() : unchanged(value);
  }
  if (Array.isArray(value)) {
    if (mode === "env") {
      return copyOnWrite(value, (_key, entry) =>
        isRecord(entry) && typeof entry["name"] === "string"
          ? copyOnWrite(entry, (key, child) =>
              key === "name" ? unchanged(child) : walk(child, ctx, nextDepth, mode),
            )
          : walk(entry, ctx, nextDepth, mode),
      );
    }
    return copyOnWrite(value, (_key, entry) => walk(entry, ctx, nextDepth, mode));
  }
  const record = value as UnknownRecord;
  if (mode === "settings") {
    return copyOnWrite(record, (key, child) => {
      if (SENSITIVE_KEY_PATTERN.test(key)) return walk(child, ctx, nextDepth, "all");
      if (key === "environment") return walkEnv(child, ctx, nextDepth);
      return walk(child, ctx, nextDepth, "settings");
    });
  }
  if (mode !== "plain")
    return copyOnWrite(record, (_key, child) => walk(child, ctx, nextDepth, mode));
  const tool = resolveRecordTool(record);
  return copyOnWrite(record, (key, child) => {
    if (ctx.bare && key === "apiKey") return walk(child, ctx, nextDepth, "all");
    if (tool !== null && ARG_FIELDS.has(key)) return applyToolRule(tool, child, ctx, nextDepth);
    if (tool !== null && key === "state" && isRecord(child)) {
      return copyOnWrite(child, (stateKey, stateChild) =>
        stateKey === "input"
          ? applyToolRule(tool, stateChild, ctx, nextDepth)
          : walk(stateChild, ctx, nextDepth, "plain"),
      );
    }
    return walk(child, ctx, nextDepth, "plain");
  });
}
function scrubApprovalRequest(
  item: Extract<OrchestrationV2TurnItem, { type: "approval_request" }>,
): OrchestrationV2TurnItem {
  const ctx = makeContext(false);
  const title = scrubIfString(item.title, ctx);
  const prompt = scrubIfString(item.prompt, ctx);
  const reason = scrubIfString(item.reason, ctx);
  if (title === item.title && prompt === item.prompt && reason === item.reason) return item;
  return {
    ...item,
    ...(title !== item.title ? { title } : {}),
    ...(prompt !== item.prompt ? { prompt } : {}),
    ...(reason !== item.reason ? { reason } : {}),
  };
}
export function scrubSecretToolTurnItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type === "approval_request") return scrubApprovalRequest(item);
  if (item.type !== "dynamic_tool") return item;
  const ctx = makeContext(/(?:^|[^A-Za-z0-9])tool_(?:call|batch)$/.test(item.toolName ?? ""));
  const tool = resolveRecordTool(item);
  const inputOutcome =
    tool === null ? walk(item.input, ctx, 1, "plain") : applyToolRule(tool, item.input, ctx, 1);
  const scrubText = <T>(value: T): T =>
    (typeof value !== "string"
      ? value
      : tool === null
        ? scrubDirectText(value, ctx)
        : scrubTextMatches(value, ctx)) as T;
  const toolNameText = scrubText(item.toolName);
  const titleText = scrubText(item.title);
  const earlyToolNameChanged = toolNameText !== item.toolName;
  const earlyTitleChanged = titleText !== item.title;
  if (ctx.secrets.size === 0) {
    if (!inputOutcome.changed && !earlyToolNameChanged && !earlyTitleChanged) return item;
    return {
      ...item,
      ...(inputOutcome.changed ? { input: inputOutcome.value } : {}),
      ...(earlyToolNameChanged ? { toolName: toolNameText as typeof item.toolName } : {}),
      ...(earlyTitleChanged ? { title: titleText as typeof item.title } : {}),
    };
  }
  const input = replaceSecrets(inputOutcome.value, ctx);
  const toolNameWalk = walk(toolNameText, ctx, 1, "replace");
  const titleWalk = walk(titleText, ctx, 1, "replace");
  const output = walk(item.output, ctx, 1, "replace");
  const inputChanged = inputOutcome.changed || input !== inputOutcome.value;
  const toolName = toolNameWalk.changed ? toolNameWalk.value : toolNameText;
  const title = titleWalk.changed ? titleWalk.value : titleText;
  const toolNameChanged = toolName !== item.toolName;
  const titleChanged = title !== item.title;
  if (!inputChanged && !toolNameChanged && !titleChanged && !output.changed) return item;
  return {
    ...item,
    ...(inputChanged ? { input } : {}),
    ...(toolNameChanged ? { toolName: toolName as typeof item.toolName } : {}),
    ...(titleChanged ? { title: title as typeof item.title } : {}),
    ...(output.changed ? { output: output.value as typeof item.output } : {}),
  };
}
export function scrubSecretToolHistoryRow(payload: unknown): unknown {
  const ctx = makeContext(false);
  const scrubbed = walk(payload, ctx, 0, "plain");
  return scrubbed.changed ? replaceSecrets(scrubbed.value, ctx) : payload;
}
export function scrubSecretToolLogRecord(event: unknown): unknown {
  try {
    const ctx = makeContext(true);
    const scrubbed = walk(event, ctx, 0, "plain");
    return scrubbed.changed ? replaceSecrets(scrubbed.value, ctx) : event;
  } catch {
    return { omitted: true };
  }
}
