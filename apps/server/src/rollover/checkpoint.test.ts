import { assert, it } from "@effect/vitest";

import type {
  CheckpointDelta,
  ContinuityCheckpoint,
  LedgerItem,
  RolloverDigestMessage,
} from "./checkpoint.ts";
import {
  buildDigest,
  checkpointPrompt,
  parseDelta,
  renderHandoffText,
  validateAndMerge,
} from "./checkpoint.ts";

const message = (
  overrides: Partial<RolloverDigestMessage> & Pick<RolloverDigestMessage, "messageId" | "text">,
): RolloverDigestMessage => ({
  runOrdinal: 1,
  role: "assistant",
  owner: false,
  at: "2026-01-09T09:00:00.000Z",
  ...overrides,
});

const delta = (overrides: Partial<CheckpointDelta> = {}): CheckpointDelta => ({
  direction: "Ship the rollover.",
  momentum: "Steady.",
  dayOutcomes: [],
  nextActions: [],
  newItems: [],
  itemUpdates: [],
  userMessages: [],
  ...overrides,
});

type MergeResult = ReturnType<typeof validateAndMerge>;
const pass = (result: MergeResult): Extract<MergeResult, { ok: true }> => {
  if (!result.ok) throw new Error(`expected the merge to pass: ${result.problem}`);
  return result;
};

const ledgerItem = (
  overrides: Partial<LedgerItem> & Pick<LedgerItem, "id" | "kind" | "quote">,
): LedgerItem => ({
  gloss: "gloss",
  source: { messageId: "message:1", role: "user", at: "2026-01-01T09:00:00.000Z" },
  firstSeen: "2026-01-01",
  status: "open",
  ...overrides,
});

const dayAfter20260101 = (offset: number): string => {
  const monthLengths = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  let month = 1;
  let day = offset + 1;
  while (day > (monthLengths[month - 1] ?? 31)) {
    day -= monthLengths[month - 1] ?? 31;
    month += 1;
  }
  return `2026-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
};

const checkpointWithLedger = (
  ledger: ReadonlyArray<LedgerItem>,
  overrides: Partial<ContinuityCheckpoint> = {},
): ContinuityCheckpoint => ({
  version: 1,
  localDate: "2026-03-01",
  previousLocalDate: null,
  coveredRuns: { from: null, to: null },
  direction: "Direction text.",
  momentum: "Momentum text.",
  dayOutcomes: [],
  nextActions: [],
  ledger,
  userMessages: [],
  dropped: { source: 0, quote: 0, health: 0 },
  ...overrides,
});

it("drops a new item whose quote is not in the cited message and counts it", () => {
  const result = validateAndMerge({
    delta: delta({
      newItems: [
        { kind: "nuance", quote: "deploy uses bun", gloss: "a", messageId: "message:1" },
        { kind: "nuance", quote: "uses bun for tests", gloss: "b", messageId: "message:1" },
        { kind: "nuance", quote: "for tests and builds", gloss: "c", messageId: "message:1" },
        { kind: "nuance", quote: "The deploy uses bun", gloss: "d", messageId: "message:1" },
        { kind: "nuance", quote: "uses npm", gloss: "fake", messageId: "message:1" },
      ],
    }),
    messages: [
      message({ messageId: "message:1", text: "The deploy uses bun for tests and builds." }),
    ],
    previousCheckpoint: null,
    localDate: "2026-01-10",
    coveredRuns: { from: 1, to: 1 },
  });
  const merged = pass(result);
  assert.equal(merged.dropped.quote, 1);
  assert.equal(merged.dropped.source, 0);
  assert.equal(merged.checkpoint.ledger.length, 4);
  assert.isFalse(merged.checkpoint.ledger.some((item) => item.quote === "uses npm"));
});

it("drops a new item whose cited message is not in the digest", () => {
  const messages = ["alpha", "bravo", "charlie", "delta"].map((text, index) =>
    message({ messageId: `message:${index + 1}`, text, runOrdinal: index + 1 }),
  );
  const items = messages.map((source, index) => ({
    kind: "nuance" as const,
    quote: source.text,
    gloss: `item ${index}`,
    messageId: source.messageId,
  }));
  const result = validateAndMerge({
    delta: delta({
      newItems: [...items, { kind: "nuance", quote: "ghost", gloss: "x", messageId: "message:99" }],
    }),
    messages,
    previousCheckpoint: null,
    localDate: "2026-01-10",
    coveredRuns: { from: 1, to: 4 },
  });
  const merged = pass(result);
  assert.equal(merged.dropped.source, 1);
  assert.equal(merged.dropped.quote, 0);
  assert.equal(merged.checkpoint.ledger.length, 4);
  assert.isFalse(merged.checkpoint.ledger.some((item) => item.source.messageId === "message:99"));
});

it("downgrades a member-sourced decision to nuance", () => {
  const memberMessage = message({
    messageId: "message:1",
    role: "member",
    text: "We will use SQLite for storage.",
  });
  const agentMessage = message({ messageId: "message:2", text: "Storage review is pending." });
  const result = validateAndMerge({
    delta: delta({
      newItems: [
        {
          kind: "decision_uncaptured",
          quote: "use SQLite for storage",
          gloss: "member proposed it",
          messageId: "message:1",
        },
        {
          kind: "in_flight",
          quote: "Storage review is pending",
          gloss: "review",
          messageId: "message:2",
        },
      ],
    }),
    messages: [memberMessage, agentMessage],
    previousCheckpoint: null,
    localDate: "2026-01-10",
    coveredRuns: { from: 1, to: 1 },
  });
  const merged = pass(result);
  assert.equal(merged.dropped.authorityDowngrades, 1);
  assert.equal(
    merged.checkpoint.ledger.find((item) => item.quote === "use SQLite for storage")?.kind,
    "nuance",
  );
});

it("fails when an owner message is not accounted for exactly once", () => {
  const messages = [
    message({ messageId: "message:1", role: "user", owner: true, text: "Ship it." }),
    message({ messageId: "message:2", role: "user", owner: true, text: "And tag it." }),
  ];
  const missing = validateAndMerge({
    delta: delta({ userMessages: [{ messageId: "message:1", disposition: "chatter" }] }),
    messages,
    previousCheckpoint: null,
    localDate: "2026-01-10",
    coveredRuns: { from: 1, to: 2 },
  });
  assert.isFalse(missing.ok);
  if (missing.ok) return;
  assert.deepEqual(missing.missingMessageIds, ["message:2"]);

  const uncaptured = validateAndMerge({
    delta: delta({
      userMessages: [
        { messageId: "message:1", disposition: "captured" },
        { messageId: "message:2", disposition: "chatter" },
      ],
    }),
    messages,
    previousCheckpoint: null,
    localDate: "2026-01-10",
    coveredRuns: { from: 1, to: 2 },
  });
  assert.isFalse(uncaptured.ok);
  if (uncaptured.ok) return;
  assert.deepEqual(uncaptured.missingMessageIds, ["message:1"]);
});

it("rejects a reply that loses too many new items or states no direction", () => {
  const messages = [message({ messageId: "message:1", text: "alpha" })];
  const lossy = validateAndMerge({
    delta: delta({
      newItems: [{ kind: "nuance", quote: "made up", gloss: "x", messageId: "message:1" }],
    }),
    messages,
    previousCheckpoint: null,
    localDate: "2026-01-10",
    coveredRuns: { from: 1, to: 1 },
  });
  assert.isFalse(lossy.ok);

  const emptyDirection = validateAndMerge({
    delta: delta({
      direction: "   ",
      newItems: [{ kind: "nuance", quote: "alpha", gloss: "x", messageId: "message:1" }],
    }),
    messages,
    previousCheckpoint: null,
    localDate: "2026-01-10",
    coveredRuns: { from: 1, to: 1 },
  });
  assert.isFalse(emptyDirection.ok);
});

it("carries old items byte-identically over three days and only changes status", () => {
  const day1 = pass(
    validateAndMerge({
      delta: delta({
        newItems: [
          {
            kind: "preference_hint",
            quote: "Never merge on Fridays",
            gloss: "Friday deploys are banned",
            messageId: "message:1",
          },
        ],
        userMessages: [{ messageId: "message:1", disposition: "chatter" }],
      }),
      messages: [
        message({
          messageId: "message:1",
          role: "user",
          owner: true,
          text: "Never merge on Fridays.",
        }),
      ],
      previousCheckpoint: null,
      localDate: "2026-01-09",
      coveredRuns: { from: 1, to: 1 },
    }),
  ).checkpoint;
  const firstItem = day1.ledger[0];
  assert.isDefined(firstItem);
  if (firstItem === undefined) return;

  const day2 = pass(
    validateAndMerge({
      delta: delta({
        newItems: [
          {
            kind: "in_flight",
            quote: "Merge the branch",
            gloss: "merge pending",
            messageId: "message:2",
          },
        ],
        userMessages: [{ messageId: "message:2", disposition: "outcome" }],
      }),
      messages: [
        message({
          messageId: "message:2",
          role: "user",
          owner: true,
          text: "Merge the branch today.",
          at: "2026-01-10T09:00:00.000Z",
        }),
      ],
      previousCheckpoint: day1,
      localDate: "2026-01-10",
      coveredRuns: { from: 2, to: 2 },
    }),
  ).checkpoint;
  assert.deepEqual(
    day2.ledger.find((item) => item.id === firstItem.id),
    firstItem,
  );

  const day3 = pass(
    validateAndMerge({
      delta: delta({
        itemUpdates: [
          {
            id: firstItem.id,
            status: "resolved",
            resolution: { text: "Merged on Monday.", messageId: "message:3" },
          },
        ],
        userMessages: [{ messageId: "message:3", disposition: "outcome" }],
      }),
      messages: [
        message({
          messageId: "message:3",
          role: "user",
          owner: true,
          text: "Merged on Monday.",
          at: "2026-01-11T09:00:00.000Z",
        }),
      ],
      previousCheckpoint: day2,
      localDate: "2026-01-11",
      coveredRuns: { from: 3, to: 3 },
    }),
  ).checkpoint;

  assert.deepEqual(
    day3.ledger.find((item) => item.id === firstItem.id),
    {
      ...firstItem,
      status: "resolved",
      resolution: { text: "Merged on Monday.", messageId: "message:3" },
    },
  );
  assert.equal(day3.ledger.find((item) => item.kind === "in_flight")?.status, "open");
  assert.equal(new Set(day3.ledger.map((item) => item.id)).size, day3.ledger.length);
});

it("ignores updates for unknown items or a missing resolution message", () => {
  const previous = pass(
    validateAndMerge({
      delta: delta({
        newItems: [
          {
            kind: "open_question",
            quote: "Which branch",
            gloss: "release target",
            messageId: "message:1",
          },
        ],
      }),
      messages: [message({ messageId: "message:1", text: "Which branch do we release?" })],
      previousCheckpoint: null,
      localDate: "2026-01-09",
      coveredRuns: { from: 1, to: 1 },
    }),
  ).checkpoint;
  const item = previous.ledger[0];
  assert.isDefined(item);
  if (item === undefined) return;

  const result = pass(
    validateAndMerge({
      delta: delta({
        itemUpdates: [
          {
            id: "L2026-01-09-99",
            status: "resolved",
            resolution: { text: "unknown", messageId: "message:9" },
          },
          {
            id: item.id,
            status: "resolved",
            resolution: { text: "ghost source", messageId: "message:9" },
          },
        ],
      }),
      messages: [],
      previousCheckpoint: previous,
      localDate: "2026-01-10",
      coveredRuns: { from: 2, to: 2 },
    }),
  );
  assert.equal(result.dropped.ignoredUpdates, 2);
  assert.equal(result.checkpoint.ledger.find((entry) => entry.id === item.id)?.status, "open");
});

it("renders owner messages newest first and verbatim", () => {
  const users = [
    message({
      messageId: "message:1",
      role: "user",
      owner: true,
      runOrdinal: 1,
      text: "alpha owner text",
      at: "2026-01-09T08:00:00.000Z",
    }),
    message({
      messageId: "message:2",
      role: "user",
      owner: true,
      runOrdinal: 2,
      text: "bravo owner text",
      at: "2026-01-09T09:00:00.000Z",
    }),
    message({
      messageId: "message:3",
      role: "user",
      owner: true,
      runOrdinal: 3,
      text: "charlie owner text",
      at: "2026-01-09T10:00:00.000Z",
    }),
  ];
  const checkpoint = pass(
    validateAndMerge({
      delta: delta({
        userMessages: users.map((entry) => ({
          messageId: entry.messageId,
          disposition: "chatter" as const,
        })),
      }),
      messages: users,
      previousCheckpoint: null,
      localDate: "2026-01-10",
      coveredRuns: { from: 1, to: 3 },
    }),
  ).checkpoint;

  const text = renderHandoffText(checkpoint, { now: Date.parse("2026-01-20T00:00:00.000Z") });
  assert.include(text, "<day_handoff>");
  assert.include(text, "<user_messages_since_last_refresh>");
  const charlie = text.indexOf("charlie owner text");
  const bravo = text.indexOf("bravo owner text");
  const alpha = text.indexOf("alpha owner text");
  assert.isAbove(charlie, -1);
  assert.isTrue(charlie < bravo && bravo < alpha);
  assert.isTrue(text.length < 12_000 + 8_000);
});

it("never drops owner messages and truncates the oldest to 600 characters when over the cap", () => {
  const oldest = `Needle start ${"x".repeat(900)} Needle end`;
  const digest = buildDigest({
    messages: [
      message({ messageId: "message:1", role: "user", owner: true, text: oldest, runOrdinal: 1 }),
      message({
        messageId: "message:2",
        role: "user",
        owner: true,
        text: "second owner",
        runOrdinal: 2,
      }),
      message({
        messageId: "message:3",
        role: "member",
        text: `member body ${"y".repeat(2_000)}`,
        runOrdinal: 2,
      }),
      message({ messageId: "message:4", role: "assistant", text: "assistant body", runOrdinal: 3 }),
    ],
    previousCheckpoint: null,
    capChars: 1_000,
  });
  assert.deepEqual(digest.includedMessageIds, ["message:1", "message:2"]);
  assert.equal(digest.truncatedUserMessages, 1);
  assert.include(digest.text, oldest.slice(0, 600));
  assert.notInclude(digest.text, oldest.slice(-200));
  assert.notInclude(digest.text, "member body");
  assert.notInclude(digest.text, "assistant body");
});

it("parses a fenced JSON object and rejects garbage or the wrong shape", () => {
  const reply = JSON.stringify(
    delta({
      newItems: [{ kind: "nuance", quote: "alpha", gloss: "g", messageId: "message:1" }],
    }),
  );
  const fenced = parseDelta(`Here is the checkpoint:\n\`\`\`json\n${reply}\n\`\`\``);
  assert.isTrue(fenced.ok);
  if (fenced.ok) assert.equal(fenced.delta.direction, "Ship the rollover.");

  assert.isFalse(parseDelta("I could not produce a checkpoint.").ok);
  assert.isFalse(parseDelta("```json\n{}\n```").ok);
});

it("clamps a 1,200-char direction instead of rejecting the checkpoint", () => {
  const longDirection = "Ship the rollover. ".repeat(64).slice(0, 1_200);
  assert.equal(longDirection.length, 1_200);
  const parsed = parseDelta(JSON.stringify({ ...delta(), direction: longDirection }));
  assert.isTrue(parsed.ok);
  if (!parsed.ok) return;
  assert.isTrue(parsed.delta.direction.length <= 800);
  assert.isTrue(parsed.delta.direction.endsWith(".…"));
  assert.isTrue(longDirection.startsWith(parsed.delta.direction.slice(0, -1)));

  const longMomentum = "Steady progress. ".repeat(40).slice(0, 600);
  const parsedMomentum = parseDelta(JSON.stringify({ ...delta(), momentum: longMomentum }));
  assert.isTrue(parsedMomentum.ok);
  if (!parsedMomentum.ok) return;
  assert.isTrue(parsedMomentum.delta.momentum.length <= 400);
  assert.isTrue(parsedMomentum.delta.momentum.endsWith(".…"));

  const merged = pass(
    validateAndMerge({
      delta: delta({ direction: longDirection }),
      messages: [],
      previousCheckpoint: null,
      localDate: "2026-01-10",
      coveredRuns: { from: null, to: null },
    }),
  );
  assert.isTrue(merged.checkpoint.direction.length <= 800);
});

it("orders the handoff by priority with prohibitions first and newest first within a rank", () => {
  const ledger: Array<LedgerItem> = [
    ledgerItem({
      id: "L-flight",
      kind: "in_flight",
      quote: "flight marker",
      firstSeen: "2026-01-09",
    }),
    ledgerItem({ id: "L-nuance", kind: "nuance", quote: "nuance marker", firstSeen: "2026-01-10" }),
    ledgerItem({
      id: "L-promise-old",
      kind: "promise",
      quote: "promise marker",
      firstSeen: "2026-01-02",
    }),
    ledgerItem({
      id: "L-prohibit-old",
      kind: "nuance",
      quote: "Never use prohibit marker",
      firstSeen: "2026-01-01",
    }),
    ledgerItem({
      id: "L-decision",
      kind: "decision_uncaptured",
      quote: "decision marker",
      firstSeen: "2026-01-05",
    }),
    ledgerItem({
      id: "L-prohibit-kind",
      kind: "do_not_redo",
      quote: "retry loop marker",
      firstSeen: "2026-01-03",
    }),
    ledgerItem({
      id: "L-preference",
      kind: "preference_hint",
      quote: "preference marker",
      firstSeen: "2026-01-08",
    }),
    ledgerItem({
      id: "L-question",
      kind: "open_question",
      quote: "question marker",
      firstSeen: "2026-01-07",
    }),
  ];
  const text = renderHandoffText(checkpointWithLedger(ledger), {
    now: Date.parse("2026-01-12T00:00:00.000Z"),
  });
  const order = [
    "retry loop marker",
    "Never use prohibit marker",
    "decision marker",
    "promise marker",
    "preference marker",
    "question marker",
    "flight marker",
    "nuance marker",
  ].map((marker) => text.indexOf(marker));
  assert.isTrue(order.every((index) => index >= 0));
  assert.deepEqual(
    order,
    [...order].sort((left, right) => left - right),
  );
  assert.include(text, "Open items:\n");
  assert.notInclude(text, "older items in ledger");
});

it("keeps every prohibition and promise or decision in a 120-item handoff and drops oldest nuances", () => {
  const prohibitions: Array<LedgerItem> = [
    ledgerItem({ id: "L-prohibit-0", kind: "nuance", quote: "Never use prohibit000 in prod" }),
    ledgerItem({
      id: "L-prohibit-1",
      kind: "preference_hint",
      quote: "Do not use prohibit001 in prod",
    }),
    ledgerItem({
      id: "L-prohibit-2",
      kind: "open_question",
      quote: "Don't use prohibit002 in prod",
    }),
    ledgerItem({ id: "L-prohibit-3", kind: "in_flight", quote: "must not use prohibit003" }),
    ledgerItem({ id: "L-prohibit-4", kind: "nuance", quote: "stop using prohibit004" }),
    ledgerItem({ id: "L-prohibit-5", kind: "do_not_redo", quote: "retry loop prohibit005" }),
  ];
  const promised: Array<LedgerItem> = Array.from({ length: 14 }, (_, index) =>
    ledgerItem({
      id: `L-promised-${index}`,
      kind: index % 2 === 0 ? "promise" : "decision_uncaptured",
      quote: `promised marker ${String(index).padStart(3, "0")}`,
      firstSeen: "2026-01-05",
    }),
  );
  const middle: Array<LedgerItem> = [
    ...Array.from({ length: 10 }, (_, index) =>
      ledgerItem({
        id: `L-preference-${index}`,
        kind: "preference_hint",
        quote: `preference marker ${String(index).padStart(3, "0")}`,
        firstSeen: "2026-01-05",
      }),
    ),
    ...Array.from({ length: 10 }, (_, index) =>
      ledgerItem({
        id: `L-question-${index}`,
        kind: "open_question",
        quote: `question marker ${String(index).padStart(3, "0")}`,
        firstSeen: "2026-01-05",
      }),
    ),
    ...Array.from({ length: 10 }, (_, index) =>
      ledgerItem({
        id: `L-flight-${index}`,
        kind: "in_flight",
        quote: `flight marker ${String(index).padStart(3, "0")}`,
        firstSeen: "2026-01-05",
      }),
    ),
  ];
  const nuances: Array<LedgerItem> = Array.from({ length: 70 }, (_, index) =>
    ledgerItem({
      id: `L-nuance-${String(index).padStart(3, "0")}`,
      kind: "nuance",
      quote: `nuance marker ${String(index).padStart(3, "0")}`,
      firstSeen: dayAfter20260101(index),
    }),
  );
  const ledger = [...nuances, ...middle, ...promised, ...prohibitions];
  assert.equal(ledger.length, 120);

  const text = renderHandoffText(checkpointWithLedger(ledger), {
    now: Date.parse("2026-01-12T00:00:00.000Z"),
  });
  assert.isTrue(text.length <= 12_000);
  assert.include(text, "Open items:\n");
  assert.notInclude(text, "of 120 shown");
  for (const item of [...prohibitions, ...promised]) assert.include(text, item.quote);
  assert.include(text, "nuance marker 069");
  assert.include(text, "nuance marker 040");
  assert.notInclude(text, "nuance marker 039");
  assert.notInclude(text, "nuance marker 000");
  const footers = text.match(/\(\+\d+ older items in ledger\)/g) ?? [];
  assert.deepEqual(footers, ["(+40 older items in ledger)"]);

  const lines = text.split("\n");
  assert.equal(lines.at(-1), "</day_handoff>");
  const itemLines = lines.filter((line) => line.startsWith("- ["));
  assert.equal(itemLines.length, 80);
  for (const line of itemLines) {
    assert.match(line, /^- \[[^\]]+\] ".*" - gloss(?: \(open since \d{4}-\d{2}-\d{2}\))?$/);
  }
});

it("trims day outcomes before items and never cuts a line when the char budget binds", () => {
  const items: Array<LedgerItem> = Array.from({ length: 50 }, (_, index) =>
    ledgerItem({
      id: `L-long-${String(index).padStart(3, "0")}`,
      kind: "in_flight",
      quote: `item${String(index).padStart(3, "0")} ${"y".repeat(160)}`,
      gloss: `gloss${String(index).padStart(3, "0")} endmarker`,
      firstSeen: "2026-01-01",
    }),
  );
  const outcomes = Array.from({ length: 12 }, (_, index) => ({
    text: `outcome${String(index).padStart(2, "0")} ${"x".repeat(280)}`,
    messageIds: ["message:1"],
  }));
  const text = renderHandoffText(
    checkpointWithLedger(items, { dayOutcomes: outcomes, momentum: "Momentum text." }),
    { now: Date.parse("2026-01-10T00:00:00.000Z") },
  );
  assert.isTrue(text.length <= 12_000);
  for (const item of items) assert.include(text, item.quote);
  assert.include(text, "outcome00");
  assert.notInclude(text, "outcome11");
  assert.notInclude(text, "older items in ledger");
  const lines = text.split("\n");
  assert.equal(lines.at(-1), "</day_handoff>");
  for (const line of lines.filter((entry) => entry.startsWith("- ["))) {
    assert.isTrue(line.endsWith("endmarker"), line);
  }
  for (const line of lines.filter((entry) => entry.startsWith("- outcome"))) {
    assert.isTrue(line.endsWith("x".repeat(20)), line.slice(0, 40));
  }
});

it("drops whole low-priority items under the char budget and counts them in the footer", () => {
  const prohibitions: Array<LedgerItem> = Array.from({ length: 5 }, (_, index) =>
    ledgerItem({
      id: `L-long-prohibit-${index}`,
      kind: "nuance",
      quote: `Never use long prohibit${index} ${"y".repeat(120)}`,
      gloss: `gloss prohibit${index} endmarker`,
      firstSeen: "2026-01-01",
    }),
  );
  const nuances: Array<LedgerItem> = Array.from({ length: 85 }, (_, index) =>
    ledgerItem({
      id: `L-long-nuance-${String(index).padStart(3, "0")}`,
      kind: "nuance",
      quote: `long nuance${String(index).padStart(3, "0")} ${"z".repeat(160)}`,
      gloss: `gloss nuance${String(index).padStart(3, "0")} endmarker`,
      firstSeen: dayAfter20260101(index),
    }),
  );
  const ledger = [...nuances, ...prohibitions];
  const text = renderHandoffText(checkpointWithLedger(ledger), {
    now: Date.parse("2026-01-10T00:00:00.000Z"),
  });
  assert.isTrue(text.length <= 12_000);
  for (const item of prohibitions) assert.include(text, item.quote);
  const itemLines = text.split("\n").filter((line) => line.startsWith("- ["));
  assert.isTrue(itemLines.length < 80);
  for (const line of itemLines) assert.isTrue(line.endsWith("endmarker"), line);
  const footer = text.match(/\(\+(\d+) older items in ledger\)/);
  assert.isDefined(footer);
  if (footer === null) return;
  assert.equal(Number(footer[1]), ledger.length - itemLines.length);
  assert.equal(text.split("\n").at(-1), "</day_handoff>");
});

it("keeps the recall sentence and adds the tighter inclusion rules to the checkpoint prompt", () => {
  const prompt = checkpointPrompt({
    digest: "digest text",
    previousCheckpoint: null,
    localDate: "2026-01-10",
  });
  assert.include(
    prompt,
    "Aim to recall everything that matters: a missed decision costs more than a redundant item.",
  );
  assert.include(prompt, "only for something the coordinator must still act on");
  assert.include(prompt, "routine progress");
  assert.include(prompt, "belong in dayOutcomes");
  assert.include(prompt, "nuance only when it changes how future work must be done");
  assert.include(prompt, "promises the assistant made to the owner");
  assert.include(prompt, "unresolved blockers");
  assert.include(prompt, "do_not_redo lessons");
});
