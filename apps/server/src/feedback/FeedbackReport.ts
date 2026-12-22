import { AgentFeedbackKind, AgentFeedbackTrace } from "@kcode/contracts";
import { resolveKCodeMcpToolId } from "@kcode/shared/kcodeMcpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({
    description: "KCode tool name, `kcode` command, or `general`.",
  }),
  expected: FeedbackText,
  actual: FeedbackText,
  workaround: FeedbackText.annotate({ description: "What you did instead, or empty." }),
  // Annotate before the default: an annotation after it never reaches the JSON schema.
  userRequested: Schema.Boolean.annotate({ description: "The user asked for this report." }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
};

export const FeedbackInput = Schema.Struct({
  ...reportFields,
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({
      description: "How many recent turns, counting this one, the problem spans.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
});

export const FeedbackTrace = AgentFeedbackTrace;
export type FeedbackTrace = AgentFeedbackTrace;

const storedFields = {
  id: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  source: Schema.Literals(["mcp", "cli"]),
  sent: Schema.Boolean,
};

export const FeedbackReport = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace),
});

export const automaticFeedbackNote = (sent: boolean) =>
  sent
    ? "Queued metadata for delivery, including kind and subject. The report text (expected, actual, workaround), threadId, id and createdAt stayed local. No conversation was sent."
    : "Saved locally. Nothing was sent.";

/** The local report and delivery status for automatic feedback. */
export const FeedbackSubmitResult = Schema.Struct({
  ...reportFields,
  ...storedFields,
  note: Schema.optionalKey(Schema.String),
  trace: Schema.NullOr(FeedbackTrace.mapFields(Struct.omit(["entries"]))),
});

export const FEEDBACK_AWAITING_APPROVAL_NOTE =
  "The user sees this report in a card and chooses there whether to send it and whether to include the conversation. Nothing is sent until they do, and you will not learn their choice. Do not wait for it or send it another way. Call again only if the user asks to change it; that shows a new card.";

/** What `kcode_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

export const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in KCode under Settings > Labs, then try again.";

export class FeedbackOffError extends Schema.TaggedError<FeedbackOffError>()(
  "FeedbackOffError",
  {},
) {
  override get message() {
    return FEEDBACK_OFF_MESSAGE;
  }
}

export type FeedbackSource = "mcp" | "cli";

// Requested reports count when their card is shown, unprompted ones when stored.
export const MAX_REPORTS_PER_TURN = 3;
// Reports from no turn, such as `kcode feedback`, have no turn to count in.
export const MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR = 10;

// One machine sends a problem (a subject and the failed call it follows) once in this long, so a
// day's reports of a problem count machines. Repeats are kept here and not sent.
export const REPEAT_REPORT_WINDOW_HOURS = 24;

export class FeedbackLimitError extends Schema.TaggedError<FeedbackLimitError>()(
  "FeedbackLimitError",
  { scope: Schema.Literals(["turn", "hour", "cards"]) },
) {
  override get message() {
    switch (this.scope) {
      case "turn":
        return `This turn already sent ${MAX_REPORTS_PER_TURN} agent feedback reports; nothing was sent.`;
      case "cards":
        return `This turn already showed the user ${MAX_REPORTS_PER_TURN} agent feedback reports to approve; nothing was shown.`;
      case "hour":
        return `This machine already sent ${MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR} agent feedback reports outside a turn in the last hour; nothing was sent.`;
    }
  }
}

export class FeedbackNotRequestedError extends Schema.TaggedError<FeedbackNotRequestedError>()(
  "FeedbackNotRequestedError",
  { source: Schema.Literals(["mcp", "cli"]) },
) {
  override get message() {
    return this.source === "cli"
      ? "Agent feedback is set to When I ask: ask your agent in a thread to send it, so you can approve what is sent."
      : "Agent feedback is set to When I ask: send a report only when the user asks for one.";
  }
}

export class FeedbackStorageError extends Schema.TaggedError<FeedbackStorageError>()(
  "FeedbackStorageError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not save agent feedback.";
  }
}

/** The MCP client label `kcode feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "kcode feedback cli";

/** Listed `kcode` command paths a report may name. */
const KCODE_CLI_COMMANDS: ReadonlyArray<string> = [
  "kcode",
  "kcode help",
  "kcode serve",
  "kcode app",
  "kcode pair",
  "kcode auth",
  "kcode auth pairing",
  "kcode auth pairing create",
  "kcode auth pairing list",
  "kcode auth pairing revoke",
  "kcode auth permanent-code",
  "kcode auth permanent-code status",
  "kcode auth permanent-code create",
  "kcode auth permanent-code reveal",
  "kcode auth permanent-code rotate",
  "kcode auth permanent-code revoke",
  "kcode auth session",
  "kcode auth session issue",
  "kcode auth session list",
  "kcode auth session revoke",
  "kcode auth connect-device",
  "kcode auth connect-device approve",
  "kcode auth connect-device list",
  "kcode auth connect-device revoke",
  "kcode environment",
  "kcode environment name",
  "kcode environment link",
  "kcode environment list",
  "kcode environment unlink",
  "kcode mcp",
  "kcode mcp url",
  "kcode browser",
  "kcode browser open",
  "kcode browser setup",
  "kcode project",
  "kcode project add",
  "kcode project remove",
  "kcode project rename",
  "kcode maestro",
  "kcode thread",
  "kcode thread list",
  "kcode thread start",
  "kcode thread send",
  "kcode thread show",
  "kcode thread configure",
  "kcode feedback",
  "kcode feedback list",
  "kcode workflow",
  "kcode workflow start",
  "kcode workflow list",
  "kcode workflow show",
  "kcode workflow resume",
  "kcode workflow cancel",
  "kcode workflow signal",
  "kcode workflow withdraw",
  "kcode workflow questions",
  "kcode workflow hooks",
  "kcode workflow store",
  "kcode workflow store list",
  "kcode workflow store set",
  "kcode workflow store delete",
  "kcode up",
  "kcode status",
  "kcode service",
  "kcode service install",
  "kcode service restart",
  "kcode service uninstall",
  "kcode service status",
  "kcode service protect",
  "kcode update",
  "kcode install",
  "kcode uninstall",
  "kcode theme",
  "kcode theme set",
  "kcode theme clear",
  "kcode theme show",
  "kcode trace",
  "kcode trace summary",
  "kcode doctor",
  "kcode policy",
  "kcode policy show",
  "kcode policy check",
  "kcode policy templates",
  "kcode policy settings",
  "kcode triage",
  "kcode connect",
  "kcode connect link",
  "kcode connect login",
  "kcode connect logout",
  "kcode connect publish",
  "kcode connect request",
  "kcode connect request status",
  "kcode connect request cancel",
  "kcode connect status",
  "kcode connect unlink",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `kcode-direct` for KCode tools it keeps out of Code Mode.
const KCODE_PREFIX = /^(?:mcp[-_]{1,2})?kcode(?:[-_]direct)?(?:_{1,2}|[.:/])/iu;

/** The bare name of a registered KCode tool however a provider prefixed it, else undefined. */
export const resolveKCodeToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  if (toolNames.includes(name)) return name;
  const tool = resolveKCodeMcpToolId(name) ?? name.replace(KCODE_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `kcode-<thread>_`, underscores and all: the longest name wins.
  if (!/^kcode-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: a KCode tool, a `kcode` command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (KCODE_CLI_COMMANDS.includes(subject)) return subject;
  return resolveKCodeToolName(subject, toolNames) ?? "general";
};
