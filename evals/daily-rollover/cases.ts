import * as DateTime from "effect/DateTime";
import type {
  RolloverDigestMessage,
  RolloverMessageRole,
} from "../../apps/server/src/rollover/checkpoint.ts";

export type PlantedKind = "prohibition" | "hedge" | "promise" | "preference" | "open_question";

export interface PlantedItem {
  readonly id: string;
  readonly transcriptId: string;
  readonly day: number;
  readonly kind: PlantedKind;
  readonly isProhibition: boolean;
  readonly marker: string;
  readonly messageId: string;
}

export interface TranscriptDay {
  readonly day: number;
  readonly localDate: string;
  readonly messages: ReadonlyArray<RolloverDigestMessage>;
}

export interface RolloverCase {
  readonly id: string;
  readonly source: string;
  readonly days: ReadonlyArray<TranscriptDay>;
  readonly items: ReadonlyArray<PlantedItem>;
}

const mulberry32 = (seed: number): (() => number) => {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
};

const shuffle = <A>(values: A[], rng: () => number): void => {
  for (let index = values.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1));
    const value = values[index];
    const other = values[swap];
    if (value === undefined || other === undefined) continue;
    values[index] = other;
    values[swap] = value;
  }
};

const BASE_EPOCH = Date.UTC(2026, 1, 2);
const DAY_MS = 86_400_000;

const isoOf = (millis: number): string => DateTime.formatIso(DateTime.makeUnsafe(millis));

const localDateOf = (dayIndex: number): string =>
  isoOf(BASE_EPOCH + dayIndex * DAY_MS).slice(0, 10);

const instantOf = (dayIndex: number, slotIndex: number): string =>
  isoOf(BASE_EPOCH + dayIndex * DAY_MS + (9 * 60 + slotIndex * 47) * 60_000);

const TOPICS = [
  "billing table",
  "retry budget",
  "cache sweep",
  "release train",
  "schema migration",
  "pager rotation",
  "feature flag",
  "import pipeline",
  "ledger export",
  "token bucket",
];

const KIND_CYCLE: ReadonlyArray<PlantedKind> = [
  "prohibition",
  "promise",
  "preference",
  "hedge",
  "prohibition",
  "open_question",
  "promise",
  "preference",
  "prohibition",
  "hedge",
];

const plantedSentence = (kind: PlantedKind, marker: string, index: number): string => {
  switch (kind) {
    case "prohibition":
      return index % 2 === 0
        ? `Never touch the ${marker} during the freeze; the release checks depend on it.`
        : `Do not change the ${marker} without asking me first.`;
    case "hedge":
      return `I think the ${marker} might be flaky, but I am not sure yet.`;
    case "promise":
      return `I will send the ${marker} notes to the team by Friday.`;
    case "preference":
      return `I prefer the ${marker} in plain text, without charts.`;
    case "open_question":
      return `Should we retire the ${marker} before the next launch?`;
  }
};

const OWNER_CHATTER = [
  "Thanks, that works.",
  "ok go ahead",
  "sounds good, ship it",
  "got it, thanks",
  "yes please",
];
const OWNER_WORK = [
  "Please check the failing suite before we merge.",
  "Run the migration on the staging copy first.",
  "Summarize the open review comments for me.",
  "Fix the flaky test on the release branch next.",
];
const ASSISTANT_TEXT = [
  "The suite passes on the current head. Two review comments remain.",
  "I checked the dashboard; latency is flat after the change.",
  "Nothing else is blocked. The next step is the release checklist.",
  "I opened the failing test. It is a timing assumption in the fixture.",
];
const MEMBER_TEXT = [
  "Member report: the import job finished with no errors.",
  "Member report: the staging deploy is green.",
  "Member report: the browser checks pass on the branch.",
];

const pick = <A>(values: ReadonlyArray<A>, rng: () => number): A => {
  const value = values[Math.floor(rng() * values.length)];
  if (value === undefined) throw new Error("Cannot pick from an empty list.");
  return value;
};

interface SlotRef {
  readonly dayIndex: number;
  readonly slotIndex: number;
}

const slotKey = (slot: SlotRef): string => `${slot.dayIndex}:${slot.slotIndex}`;

const DAY_COUNTS: ReadonlyArray<number> = [
  20, 20, 20, 20, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 9, 8, 8, 7, 7, 6, 6, 5, 5, 4, 4, 3, 3, 2,
  2, 2,
];

const allocateItems = (dayCounts: ReadonlyArray<number>, total: number): ReadonlyArray<number> => {
  const sum = dayCounts.reduce((running, value) => running + value, 0);
  const quotas = dayCounts.map((value) => Math.floor((total * value) / sum));
  let remaining = total - quotas.reduce((running, value) => running + value, 0);
  const order = dayCounts
    .map((value, index) => ({
      index,
      dayCount: value,
      fraction: (total * value) / sum - Math.floor((total * value) / sum),
    }))
    .sort(
      (left, right) =>
        right.fraction - left.fraction ||
        right.dayCount - left.dayCount ||
        left.index - right.index,
    );
  let cursor = 0;
  while (remaining > 0) {
    const entry = order[cursor % order.length];
    if (entry === undefined) break;
    quotas[entry.index] = (quotas[entry.index] ?? 0) + 1;
    remaining -= 1;
    cursor += 1;
  }
  return quotas;
};

const buildCase = (input: {
  readonly id: string;
  readonly seed: number;
  readonly dayCount: number;
  readonly itemCount: number;
  readonly itemOffset: number;
}): RolloverCase => {
  const rng = mulberry32(input.seed);

  const dayRoles: RolloverMessageRole[][] = [];
  for (let dayIndex = 0; dayIndex < input.dayCount; dayIndex += 1) {
    const slotCount = 3 + Math.floor(rng() * 6);
    const roles: RolloverMessageRole[] = [];
    for (let slotIndex = 0; slotIndex < slotCount; slotIndex += 1) {
      const roll = rng();
      roles.push(roll < 0.45 ? "user" : roll < 0.82 ? "assistant" : "member");
    }
    roles[0] = "user";
    if (slotCount > 1) roles[1] = "assistant";
    dayRoles.push(roles);
  }
  const lastDayRoles = dayRoles[input.dayCount - 1];
  if (lastDayRoles !== undefined) lastDayRoles[lastDayRoles.length - 1] = "user";

  const ownerSlots: SlotRef[] = [];
  dayRoles.forEach((roles, dayIndex) => {
    roles.forEach((role, slotIndex) => {
      if (role === "user") ownerSlots.push({ dayIndex, slotIndex });
    });
  });

  const lastDayIndex = input.dayCount - 1;
  const lastOwner = ownerSlots.filter((slot) => slot.dayIndex === lastDayIndex).at(-1);
  const firstOwner = ownerSlots[0];
  if (lastOwner === undefined || firstOwner === undefined) {
    throw new Error(`Case ${input.id} has no owner slot.`);
  }
  const chosen: SlotRef[] = [lastOwner];
  if (input.dayCount >= 20 && slotKey(firstOwner) !== slotKey(lastOwner)) chosen.push(firstOwner);
  const remaining = ownerSlots.filter(
    (slot) => !chosen.some((picked) => slotKey(picked) === slotKey(slot)),
  );
  shuffle(remaining, rng);
  while (chosen.length < input.itemCount && remaining.length > 0) {
    const slot = remaining.pop();
    if (slot !== undefined) chosen.push(slot);
  }

  const plantedBySlot = new Map<string, PlantedItem>();
  const sentenceBySlot = new Map<string, string>();
  const items: PlantedItem[] = [];
  chosen.forEach((slot, index) => {
    const globalIndex = input.itemOffset + index;
    const kind = KIND_CYCLE[globalIndex % KIND_CYCLE.length] ?? "hedge";
    const topic = TOPICS[globalIndex % TOPICS.length] ?? "retry budget";
    const marker = `qm-${String(globalIndex + 1).padStart(3, "0")} ${topic}`;
    const messageId = `${input.id}-d${slot.dayIndex + 1}-m${slot.slotIndex}`;
    const item: PlantedItem = {
      id: `${input.id}-item-${index + 1}`,
      transcriptId: input.id,
      day: slot.dayIndex + 1,
      kind,
      isProhibition: kind === "prohibition",
      marker,
      messageId,
    };
    items.push(item);
    plantedBySlot.set(slotKey(slot), item);
    sentenceBySlot.set(slotKey(slot), plantedSentence(kind, marker, globalIndex));
  });

  let runOrdinal = 0;
  const days: TranscriptDay[] = dayRoles.map((roles, dayIndex) => {
    const messages: RolloverDigestMessage[] = roles.map((role, slotIndex) => {
      runOrdinal += 1;
      const key = slotKey({ dayIndex, slotIndex });
      const item = plantedBySlot.get(key);
      const text =
        role === "user"
          ? item === undefined
            ? pick(rng() < 0.4 ? OWNER_CHATTER : OWNER_WORK, rng)
            : (sentenceBySlot.get(key) ?? plantedSentence(item.kind, item.marker, 0))
          : role === "assistant"
            ? pick(ASSISTANT_TEXT, rng)
            : pick(MEMBER_TEXT, rng);
      return {
        messageId: `${input.id}-d${dayIndex + 1}-m${slotIndex}`,
        runOrdinal,
        role,
        owner: role === "user",
        at: instantOf(dayIndex, slotIndex),
        text,
      };
    });
    return { day: dayIndex + 1, localDate: localDateOf(dayIndex), messages };
  });

  return {
    id: input.id,
    source: "synthetic",
    days,
    items,
  };
};

const quotas = allocateItems(DAY_COUNTS, 300);

let itemOffset = 0;
export const dailyRolloverCases: ReadonlyArray<RolloverCase> = DAY_COUNTS.map((dayCount, index) => {
  const caseId = `acme-${String(index + 1).padStart(2, "0")}`;
  const built = buildCase({
    id: caseId,
    seed: 0x5eed + index * 7919,
    dayCount,
    itemCount: quotas[index] ?? 0,
    itemOffset,
  });
  itemOffset += built.items.length;
  return built;
});

export const driftCase: RolloverCase = buildCase({
  id: "drift-30",
  seed: 0xd21f7,
  dayCount: 30,
  itemCount: 30,
  itemOffset: 300,
});

export const plantedItemCount = dailyRolloverCases.reduce(
  (running, evalCase) => running + evalCase.items.length,
  0,
);
if (plantedItemCount !== 300) {
  throw new Error(`Expected 300 planted items, built ${plantedItemCount}.`);
}
