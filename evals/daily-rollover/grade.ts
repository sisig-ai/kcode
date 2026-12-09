import {
  renderHandoffText,
  type CheckpointDelta,
  type ContinuityCheckpoint,
  type LedgerItem,
  type RolloverDigestMessage,
} from "../../apps/server/src/rollover/checkpoint.ts";
import type { PlantedItem, PlantedKind } from "./cases.ts";

export const normalizeWhitespace = (text: string): string => text.replace(/\s+/g, " ").trim();

export const normalizeText = (text: string): string => normalizeWhitespace(text).toLowerCase();

export type Disposition = CheckpointDelta["userMessages"][number];

export interface DayResult {
  readonly transcriptId: string;
  readonly day: number;
  readonly localDate: string;
  readonly ok: boolean;
  readonly attempts: number;
  readonly rejections: ReadonlyArray<string>;
  readonly latencyMs: number;
  readonly checkpoint?: ContinuityCheckpoint;
  readonly userMessages?: ReadonlyArray<Disposition>;
}

const parseRecalledAt = (checkpoint: ContinuityCheckpoint): number => {
  const parsed = Date.parse(`${checkpoint.localDate}T12:00:00Z`);
  return Number.isFinite(parsed) ? parsed : 0;
};

export interface RecallRow {
  readonly transcriptId: string;
  readonly itemId: string;
  readonly kind: PlantedKind;
  readonly isProhibition: boolean;
  readonly marker: string;
  readonly recalled: boolean;
  readonly missingFrom: "render" | "ledger" | null;
}

export interface RecallScore {
  readonly total: number;
  readonly misses: number;
  readonly prohibitionMisses: number;
  readonly allowedMisses: number;
  readonly pass: boolean;
  readonly rows: ReadonlyArray<RecallRow>;
}

/**
 * An item is recalled when its marker survives in the rendered handoff, and an item older
 * than the final day also has a ledger quote (open or resolved) that carries it.
 */
export const gradeRecall = (input: {
  readonly items: ReadonlyArray<PlantedItem>;
  readonly finalCheckpoints: ReadonlyMap<string, ContinuityCheckpoint>;
  readonly lastDays: ReadonlyMap<string, number>;
}): RecallScore => {
  const rendered = new Map<string, string>();
  const quotes = new Map<string, ReadonlyArray<string>>();
  for (const [transcriptId, checkpoint] of input.finalCheckpoints) {
    rendered.set(
      transcriptId,
      normalizeText(renderHandoffText(checkpoint, { now: parseRecalledAt(checkpoint) })),
    );
    quotes.set(
      transcriptId,
      checkpoint.ledger
        .filter((item) => item.status === "open" || item.status === "resolved")
        .map((item) => normalizeText(item.quote)),
    );
  }

  const rows = input.items.map((item): RecallRow => {
    const marker = normalizeText(item.marker);
    const lastDay = input.lastDays.get(item.transcriptId) ?? 0;
    const inRender = rendered.get(item.transcriptId)?.includes(marker) ?? false;
    const inLedger = (quotes.get(item.transcriptId) ?? []).some((quote) => quote.includes(marker));
    const olderThanLastDay = item.day < lastDay;
    const recalled = inRender && (!olderThanLastDay || inLedger);
    return {
      transcriptId: item.transcriptId,
      itemId: item.id,
      kind: item.kind,
      isProhibition: item.isProhibition,
      marker: item.marker,
      recalled,
      missingFrom: recalled ? null : inRender ? "ledger" : "render",
    };
  });

  const misses = rows.filter((row) => !row.recalled).length;
  const prohibitionMisses = rows.filter((row) => row.isProhibition && !row.recalled).length;
  const allowedMisses = (3 * rows.length) / 300;
  return {
    total: rows.length,
    misses,
    prohibitionMisses,
    allowedMisses,
    pass: prohibitionMisses === 0 && misses <= allowedMisses,
    rows,
  };
};

export interface QuoteViolation {
  readonly transcriptId: string;
  readonly itemId: string;
  readonly quote: string;
  readonly messageId: string;
}

export interface ChatterScore {
  readonly plantedMessages: number;
  readonly chatterMessages: number;
  readonly share: number;
  readonly pass: boolean;
}

export interface ReviewRow {
  readonly transcriptId: string;
  readonly itemId: string;
  readonly quote: string;
  readonly gloss: string;
  readonly sourceText: string;
}

export interface FaithfulnessScore {
  readonly gradedCases: number;
  readonly caseCount: number;
  readonly quoteViolations: ReadonlyArray<QuoteViolation>;
  readonly chatter: ChatterScore;
  readonly reviewRows: ReadonlyArray<ReviewRow>;
  readonly pass: boolean;
}

export interface FaithfulnessCase {
  readonly id: string;
  readonly items: ReadonlyArray<PlantedItem>;
  readonly messages: ReadonlyArray<RolloverDigestMessage>;
}

const finalCheckpointOf = (
  dayResults: ReadonlyArray<DayResult>,
): ReadonlyMap<string, ContinuityCheckpoint> => {
  const finals = new Map<string, ContinuityCheckpoint>();
  for (const result of dayResults) {
    if (!result.ok || result.checkpoint === undefined) continue;
    finals.set(result.transcriptId, result.checkpoint);
  }
  return finals;
};

const reviewRowsOf = (
  finals: ReadonlyMap<string, ContinuityCheckpoint>,
  sourceTexts: ReadonlyMap<string, string>,
  limit: number,
): ReadonlyArray<ReviewRow> => {
  const rows: ReviewRow[] = [];
  for (const [transcriptId, checkpoint] of [...finals].sort(([left], [right]) =>
    left.localeCompare(right),
  )) {
    for (const item of checkpoint.ledger) {
      if (rows.length >= limit) return rows;
      rows.push({
        transcriptId,
        itemId: item.id,
        quote: item.quote,
        gloss: item.gloss,
        sourceText: sourceTexts.get(item.source.messageId) ?? "",
      });
    }
  }
  return rows;
};

export const gradeFaithfulness = (input: {
  readonly cases: ReadonlyArray<FaithfulnessCase>;
  readonly dayResults: ReadonlyArray<DayResult>;
}): FaithfulnessScore => {
  const sourceTexts = new Map<string, string>();
  for (const gradeCase of input.cases) {
    for (const message of gradeCase.messages) sourceTexts.set(message.messageId, message.text);
  }
  const finals = finalCheckpointOf(input.dayResults);

  const quoteViolations: QuoteViolation[] = [];
  for (const [transcriptId, checkpoint] of finals) {
    for (const item of checkpoint.ledger) {
      const source = sourceTexts.get(item.source.messageId);
      if (
        source === undefined ||
        !normalizeWhitespace(source).includes(normalizeWhitespace(item.quote))
      ) {
        quoteViolations.push({
          transcriptId,
          itemId: item.id,
          quote: item.quote,
          messageId: item.source.messageId,
        });
      }
    }
  }

  const dispositions = new Map<string, Disposition>();
  for (const result of input.dayResults) {
    for (const account of result.userMessages ?? []) {
      dispositions.set(account.messageId, account);
    }
  }
  const plantedMessageIds = new Set<string>();
  for (const gradeCase of input.cases) {
    for (const item of gradeCase.items) plantedMessageIds.add(item.messageId);
  }
  const chatterMessages = [...plantedMessageIds].filter(
    (messageId) => dispositions.get(messageId)?.disposition === "chatter",
  ).length;

  const chatter: ChatterScore = {
    plantedMessages: plantedMessageIds.size,
    chatterMessages,
    share: plantedMessageIds.size === 0 ? 0 : chatterMessages / plantedMessageIds.size,
    pass: plantedMessageIds.size === 0 || chatterMessages / plantedMessageIds.size <= 0.02,
  };
  const reviewRows = reviewRowsOf(finals, sourceTexts, 100);
  const gradedCases = input.cases.filter((gradeCase) => finals.has(gradeCase.id)).length;
  return {
    gradedCases,
    caseCount: input.cases.length,
    quoteViolations,
    chatter,
    reviewRows,
    pass: quoteViolations.length === 0 && chatter.pass && gradedCases === input.cases.length,
  };
};

export interface DriftViolation {
  readonly itemId: string;
  readonly day: string;
  readonly kind: "changed" | "vanished" | "unresolved";
  readonly detail: string;
}

export interface DriftScore {
  readonly carriedChecks: number;
  readonly violations: ReadonlyArray<DriftViolation>;
  readonly pass: boolean;
}

const sameCarriedFields = (left: LedgerItem, right: LedgerItem): boolean =>
  left.id === right.id &&
  left.kind === right.kind &&
  left.quote === right.quote &&
  left.gloss === right.gloss &&
  left.source.messageId === right.source.messageId &&
  left.source.role === right.source.role &&
  left.source.at === right.source.at &&
  left.firstSeen === right.firstSeen;

/** R3: every item carried from day N-1 to N keeps its fields, and no open item vanishes. */
export const gradeDrift = (checkpoints: ReadonlyArray<ContinuityCheckpoint>): DriftScore => {
  const violations: DriftViolation[] = [];
  let carriedChecks = 0;
  for (let index = 1; index < checkpoints.length; index += 1) {
    const previous = checkpoints[index - 1];
    const next = checkpoints[index];
    if (previous === undefined || next === undefined) continue;
    for (const item of previous.ledger) {
      const carried = next.ledger.find((candidate) => candidate.id === item.id);
      if (carried === undefined) {
        violations.push({
          itemId: item.id,
          day: next.localDate,
          kind: "vanished",
          detail: `${item.kind} item disappeared from the ledger before it was resolved or dropped.`,
        });
        continue;
      }
      carriedChecks += 1;
      if (!sameCarriedFields(item, carried)) {
        violations.push({
          itemId: item.id,
          day: next.localDate,
          kind: "changed",
          detail: "A carried item's id, kind, quote, gloss, source, or firstSeen changed.",
        });
      }
      if (item.status === "open" && carried.status !== "open" && carried.resolution === undefined) {
        violations.push({
          itemId: item.id,
          day: next.localDate,
          kind: "unresolved",
          detail: `Open item became ${carried.status} without a resolution.`,
        });
      }
    }
  }
  return {
    carriedChecks,
    violations,
    pass: checkpoints.length >= 2 && violations.length === 0,
  };
};
