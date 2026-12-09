import { assert, it } from "@effect/vitest";

import type { CheckpointDelta, RolloverDigestMessage } from "./checkpoint.ts";
import { buildDigest, parseDelta, renderHandoffText, validateAndMerge } from "./checkpoint.ts";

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
  assert.isTrue(text.length < 6_000 + 8_000);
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
  assert.isFalse(parseDelta(JSON.stringify({ ...delta(), direction: "x".repeat(801) })).ok);
});
