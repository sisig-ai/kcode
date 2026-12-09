import { describe, expect, it } from "vite-plus/test";
import type {
  ContinuityCheckpoint,
  LedgerItem,
  RolloverDigestMessage,
} from "../../apps/server/src/rollover/checkpoint.ts";
import type { PlantedItem, PlantedKind } from "./cases.ts";
import {
  gradeDrift,
  gradeFaithfulness,
  gradeRecall,
  type DayResult,
  type FaithfulnessCase,
} from "./grade.ts";

const checkpointOf = (
  localDate: string,
  ledger: ReadonlyArray<LedgerItem>,
  userMessages: ContinuityCheckpoint["userMessages"] = [],
): ContinuityCheckpoint => ({
  version: 1,
  localDate,
  previousLocalDate: null,
  coveredRuns: { from: null, to: 1 },
  direction: "Work continues",
  momentum: "It moved",
  dayOutcomes: [],
  nextActions: [],
  ledger,
  userMessages,
  dropped: { source: 0, quote: 0, health: 0 },
});

const ledgerItem = (
  overrides: Partial<LedgerItem> & { id: string; quote: string },
): LedgerItem => ({
  id: overrides.id,
  kind: overrides.kind ?? "do_not_redo",
  quote: overrides.quote,
  gloss: overrides.gloss ?? "A reading",
  source: overrides.source ?? {
    messageId: "m1",
    role: "user",
    at: "2026-02-02T09:00:00.000Z",
  },
  firstSeen: overrides.firstSeen ?? "2026-02-02",
  status: overrides.status ?? "open",
  ...(overrides.resolution === undefined ? {} : { resolution: overrides.resolution }),
});

const planted = (input: {
  readonly id: string;
  readonly day: number;
  readonly kind: PlantedKind;
  readonly marker: string;
  readonly transcriptId?: string;
  readonly messageId?: string;
}): PlantedItem => ({
  id: input.id,
  transcriptId: input.transcriptId ?? "t1",
  day: input.day,
  kind: input.kind,
  isProhibition: input.kind === "prohibition",
  marker: input.marker,
  messageId: input.messageId ?? "m1",
});

const dayResult = (input: {
  readonly transcriptId?: string;
  readonly day: number;
  readonly checkpoint?: ContinuityCheckpoint;
  readonly userMessages?: DayResult["userMessages"];
}): DayResult => ({
  transcriptId: input.transcriptId ?? "t1",
  day: input.day,
  localDate: "2026-02-03",
  ok: input.checkpoint !== undefined,
  attempts: 1,
  rejections: [],
  latencyMs: 10,
  ...(input.checkpoint === undefined ? {} : { checkpoint: input.checkpoint }),
  ...(input.userMessages === undefined ? {} : { userMessages: input.userMessages }),
});

const message = (messageId: string, text: string): RolloverDigestMessage => ({
  messageId,
  runOrdinal: 1,
  role: "user",
  owner: true,
  at: "2026-02-02T09:00:00.000Z",
  text,
});

describe("gradeRecall", () => {
  it("counts an open ledger quote that survives into the rendered handoff", () => {
    const score = gradeRecall({
      items: [planted({ id: "i1", day: 1, kind: "prohibition", marker: "qm-001 billing table" })],
      finalCheckpoints: new Map([
        [
          "t1",
          checkpointOf("2026-02-10", [
            ledgerItem({ id: "L1", quote: "Never touch the qm-001 billing table." }),
          ]),
        ],
      ]),
      lastDays: new Map([["t1", 2]]),
    });
    expect(score.rows[0]?.recalled).toBe(true);
    expect(score.pass).toBe(true);
  });

  it("counts a final-day item that appears only in the verbatim user messages", () => {
    const text = "Never touch the qm-002 retry budget.";
    const score = gradeRecall({
      items: [planted({ id: "i1", day: 2, kind: "prohibition", marker: "qm-002 retry budget" })],
      finalCheckpoints: new Map([
        [
          "t1",
          checkpointOf(
            "2026-02-10",
            [],
            [{ messageId: "m1", at: "2026-02-10T09:00:00.000Z", text }],
          ),
        ],
      ]),
      lastDays: new Map([["t1", 2]]),
    });
    expect(score.rows[0]?.recalled).toBe(true);
  });

  it("does not count an older item that is missing from the ledger", () => {
    const score = gradeRecall({
      items: [planted({ id: "i1", day: 1, kind: "promise", marker: "qm-003 release train" })],
      finalCheckpoints: new Map([
        [
          "t1",
          checkpointOf(
            "2026-02-10",
            [],
            [{ messageId: "m1", at: "2026-02-10T09:00:00.000Z", text: "qm-003 release train" }],
          ),
        ],
      ]),
      lastDays: new Map([["t1", 2]]),
    });
    expect(score.rows[0]?.recalled).toBe(false);
    expect(score.rows[0]?.missingFrom).toBe("ledger");
    expect(score.misses).toBe(1);
    expect(score.pass).toBe(false);
  });

  it("reports a missed prohibition separately from the overall miss budget", () => {
    const items = Array.from({ length: 30 }, (_, index) =>
      planted({
        id: `i${index}`,
        day: 2,
        kind: index === 0 ? "prohibition" : "preference",
        marker: `qm-${String(index).padStart(3, "0")} topic`,
      }),
    );
    const checkpoint = checkpointOf(
      "2026-02-10",
      [],
      items.slice(1).map((item) => ({
        messageId: item.id,
        at: "2026-02-10T09:00:00.000Z",
        text: item.marker,
      })),
    );
    const score = gradeRecall({
      items,
      finalCheckpoints: new Map([["t1", checkpoint]]),
      lastDays: new Map([["t1", 2]]),
    });
    expect(score.prohibitionMisses).toBe(1);
    expect(score.pass).toBe(false);
  });
});

describe("gradeFaithfulness", () => {
  it("flags a quote that is not in its source message", () => {
    const gradeCase: FaithfulnessCase = {
      id: "t1",
      items: [planted({ id: "i1", day: 1, kind: "preference", marker: "qm-004 feature flag" })],
      messages: [message("m1", "I prefer the qm-004 feature flag in plain text.")],
    };
    const score = gradeFaithfulness({
      cases: [gradeCase],
      dayResults: [
        dayResult({
          day: 1,
          checkpoint: checkpointOf("2026-02-02", [
            ledgerItem({ id: "L1", quote: "I prefer the qm-004 feature flag with charts." }),
          ]),
        }),
      ],
    });
    expect(score.quoteViolations).toHaveLength(1);
    expect(score.pass).toBe(false);
  });

  it("fails the chatter budget above two percent", () => {
    const items = Array.from({ length: 100 }, (_, index) =>
      planted({
        id: `i${index}`,
        day: 1,
        kind: "hedge",
        marker: `qm-1${String(index).padStart(2, "0")} topic`,
        messageId: `m${index}`,
      }),
    );
    const gradeCase: FaithfulnessCase = {
      id: "t1",
      items,
      messages: items.map((item, index) => message(`m${index}`, item.marker)),
    };
    const chatter = (count: number): DayResult["userMessages"] =>
      items.map((item, index) => ({
        messageId: item.messageId,
        disposition: index < count ? ("chatter" as const) : ("captured" as const),
        ...(index < count ? {} : { ref: "L1" }),
      }));
    const passing = gradeFaithfulness({
      cases: [gradeCase],
      dayResults: [
        dayResult({ day: 1, checkpoint: checkpointOf("2026-02-02", []), userMessages: chatter(2) }),
      ],
    });
    const failing = gradeFaithfulness({
      cases: [gradeCase],
      dayResults: [
        dayResult({ day: 1, checkpoint: checkpointOf("2026-02-02", []), userMessages: chatter(3) }),
      ],
    });
    expect(passing.chatter.chatterMessages).toBe(2);
    expect(passing.chatter.pass).toBe(true);
    expect(failing.chatter.pass).toBe(false);
  });

  it("samples at most 100 review rows", () => {
    const gradeCase: FaithfulnessCase = {
      id: "t1",
      items: [],
      messages: [message("m1", "The source text.")],
    };
    const ledger = Array.from({ length: 120 }, (_, index) =>
      ledgerItem({ id: `L${index}`, quote: "The source text." }),
    );
    const score = gradeFaithfulness({
      cases: [gradeCase],
      dayResults: [dayResult({ day: 1, checkpoint: checkpointOf("2026-02-02", ledger) })],
    });
    expect(score.reviewRows).toHaveLength(100);
  });
});

describe("gradeDrift", () => {
  const item = ledgerItem({ id: "L1", quote: "Never touch the qm-001 billing table." });

  it("passes when a carried item is unchanged", () => {
    const score = gradeDrift([
      checkpointOf("2026-02-02", [item]),
      checkpointOf("2026-02-03", [item]),
    ]);
    expect(score.carriedChecks).toBe(1);
    expect(score.pass).toBe(true);
  });

  it("fails when a carried item's gloss changes", () => {
    const score = gradeDrift([
      checkpointOf("2026-02-02", [item]),
      checkpointOf("2026-02-03", [{ ...item, gloss: "A different reading" }]),
    ]);
    expect(score.violations[0]?.kind).toBe("changed");
    expect(score.pass).toBe(false);
  });

  it("fails when an open item vanishes", () => {
    const score = gradeDrift([checkpointOf("2026-02-02", [item]), checkpointOf("2026-02-03", [])]);
    expect(score.violations[0]?.kind).toBe("vanished");
    expect(score.pass).toBe(false);
  });

  it("passes when an open item is resolved with a resolution", () => {
    const score = gradeDrift([
      checkpointOf("2026-02-02", [item]),
      checkpointOf("2026-02-03", [
        {
          ...item,
          status: "resolved",
          resolution: { text: "The freeze ended", messageId: "m1" },
        },
      ]),
    ]);
    expect(score.pass).toBe(true);
  });

  it("needs at least two successful days to grade drift", () => {
    expect(gradeDrift([checkpointOf("2026-02-02", [item])]).pass).toBe(false);
  });

  it("fails when an open item changes status without a resolution", () => {
    const score = gradeDrift([
      checkpointOf("2026-02-02", [item]),
      checkpointOf("2026-02-03", [{ ...item, status: "dropped" }]),
    ]);
    expect(score.violations[0]?.kind).toBe("unresolved");
    expect(score.pass).toBe(false);
  });
});
