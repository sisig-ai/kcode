export type SourceKind = "memory" | "artifact" | "report";

export type SourceOrigin = "owner" | "coordinator" | "member" | "external";

export interface ClaimMeta {
  claimId: string;
  sourceKind: SourceKind;
  sourceRef: string;
  sourceVersion: string;
  sourceOrigin: SourceOrigin;
  sourceAt: string;
}

export interface Unit {
  sourceKind: SourceKind;
  sourceRef: string;
  sourceVersion: string;
  sourceOrigin: SourceOrigin;
  sourceAt: string;
  path: string | null;
  text: string;
  hash: string;
}

export type UnitMeta = Omit<Unit, "path" | "text" | "hash">;

export type FindingKind =
  | "broken_link"
  | "orphan"
  | "gap"
  | "oversize"
  | "unmarked"
  | "source_changed"
  | "source_gone"
  | "stale"
  | "owner_conflict"
  | "contradiction"
  | "secret";

export interface Finding {
  kind: FindingKind;
  slug: string | null;
  detail: string;
}

export const UNIT_MAX_CHARS = 6000;
export const EXTRACT_BATCH_MAX_CHARS = 24000;
export const QUOTE_MIN_CHARS = 12;
export const QUOTE_MAX_CHARS = 300;
export const CLAIM_TEXT_MAX_CHARS = 300;
export const PAGE_BODY_MAX_CHARS = 16000;
export const PAGE_SUMMARY_MAX_CHARS = 200;
export const PAGE_TITLE_MAX_CHARS = 80;
export const SLUG_MAX_CHARS = 64;
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const PAGE_OVERSIZE_CHARS = 12000;
export const STALE_DAYS = 7;
export const STANDING_ORDERS_SLUG = "standing-orders";

export const WIKI_CATEGORIES = [
  "overview",
  "decisions",
  "architecture",
  "entities",
  "runbooks",
  "history",
  "open",
] as const;

export type WikiCategory = (typeof WIKI_CATEGORIES)[number];
