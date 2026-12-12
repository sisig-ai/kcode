import type { WikiCitation, WikiPage } from "@kcode/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { searchWikiPages } from "../wiki/agentView.ts";
import { mirrorSemanticHits } from "./suiteSearchShared.ts";
import { mergedWikiHits, wikiMirrorPassages } from "./suiteWikiSearch.ts";

const QUERY = "unable to access my account locked out";
const CLAIM_TEXT = "Password forgotten; resetting login credentials helps the user sign in again";
const CLAIM_QUOTE = "Password forgotten, sign in denied";

const citation = (overrides: Partial<WikiCitation> = {}): WikiCitation => ({
  marker: "s2",
  claimId: "claim-password",
  sourceKind: "memory",
  sourceRef: "password-help",
  sourceVersion: "v1",
  sourceOrigin: "owner",
  sourceAt: "2026-01-01T00:00:00.000Z",
  unit: null,
  quote: CLAIM_QUOTE,
  text: CLAIM_TEXT,
  quoteState: "valid",
  ...overrides,
});

const page = (overrides: Partial<WikiPage> & { readonly slug: string }): WikiPage => ({
  pageId: `page-${overrides.slug}`,
  title: "Team handbook",
  category: "overview",
  summary: "Weekly planning notes",
  revision: 1,
  updatedAt: "2026-01-01T00:00:00.000Z",
  sourceCount: 1,
  generated: false,
  body: "Body.",
  compiledThrough: "2026-01-01T00:00:00.000Z",
  updatedBy: "seed",
  citations: [],
  linksTo: [],
  linkedFrom: [],
  ...overrides,
});

const unrelatedPage = page({
  slug: "release-schedule",
  title: "Release schedule",
  summary: "Ship dates and staffing plans",
  body: "Trains leave on Fridays after the freeze. Checklist items cover notes, owners, and rollback steps for each train.",
  citations: [
    citation({
      marker: "s9",
      claimId: "claim-trains",
      sourceRef: "freeze-note",
      quote: "Freeze lifts before trains leave.",
      text: "Trains leave after the freeze lifts.",
    }),
  ],
});

it.effect("mirror claim-only paraphrase keeps its citation and a claim excerpt", () =>
  Effect.gen(function* () {
    const claimPage = page({
      slug: "account-recovery",
      body: [
        "# Sign in recovery",
        "",
        "Release schedules, staffing plans, and office moves are handled in weekly planning meetings with the whole team.",
        "",
        `${CLAIM_TEXT} [^s2]`,
        "",
        "Recovery links expire after one day, and expired links can be issued again from settings.",
      ].join("\n"),
      citations: [citation()],
    });
    const pages = [claimPage, unrelatedPage];
    expect(searchWikiPages(pages, QUERY)).toEqual([]);

    const semantic = yield* mirrorSemanticHits({
      query: QUERY,
      passages: wikiMirrorPassages(pages),
      limit: 20,
    });
    const hits = mergedWikiHits(pages, QUERY, semantic);

    expect(hits.filter((entry) => entry.hit.slug === "account-recovery")).toHaveLength(1);
    expect(hits[0]?.hit.slug).toBe("account-recovery");
    expect(hits[0]?.hit.excerpt).toContain("resetting login credentials");
    expect(hits[0]?.hit.citations).toEqual([
      {
        marker: "s2",
        quote: CLAIM_QUOTE,
        sourceKind: "memory",
        sourceRef: "password-help",
        sourceOrigin: "owner",
        sourceAt: "2026-01-01T00:00:00.000Z",
      },
    ]);
  }),
);

it.effect("mirror early body paraphrase keeps the first chunk citation", () =>
  Effect.gen(function* () {
    const earlyPage = page({
      slug: "early-recovery",
      body: [
        `${CLAIM_TEXT} [^s1]`,
        "",
        "Release schedules, staffing plans, and office moves are handled in weekly planning meetings with the whole team.",
        "",
        "Recovery links expire after one day, and expired links can be issued again from settings.",
      ].join("\n"),
      citations: [citation({ marker: "s1" })],
    });
    const pages = [earlyPage, unrelatedPage];
    expect(searchWikiPages(pages, QUERY)).toEqual([]);

    const semantic = yield* mirrorSemanticHits({
      query: QUERY,
      passages: wikiMirrorPassages(pages),
      limit: 20,
    });
    const hits = mergedWikiHits(pages, QUERY, semantic);

    expect(hits[0]?.hit.slug).toBe("early-recovery");
    expect(hits[0]?.hit.excerpt).toContain("Password forgotten");
    expect(hits[0]?.hit.citations.map((entry) => entry.quote)).toEqual([CLAIM_QUOTE]);
  }),
);

it("first body chunk offset 0 keeps its citation", () => {
  const earlyPage = page({
    slug: "early-recovery",
    body: `${CLAIM_TEXT} [^s1]\n\nLater planning notes follow here.`,
    citations: [citation({ marker: "s1" })],
  });
  const hits = mergedWikiHits([earlyPage], "xylophone zebra quantum", [
    { id: "early-recovery", score: 0.9, offset: 0, passageKey: "chunk:0" },
  ]);
  expect(hits).toHaveLength(1);
  expect(hits[0]?.hit.excerpt).toContain("Password forgotten");
  expect(hits[0]?.hit.citations.map((entry) => entry.quote)).toEqual([CLAIM_QUOTE]);
});

it("claim passage outside the body keeps its quote and claim excerpt", () => {
  const claimPage = page({
    slug: "claim-only",
    body: "Planning notes with schedules and staffing arrangements for the coming weeks.",
    citations: [citation()],
  });
  const hits = mergedWikiHits([claimPage], "xylophone zebra quantum", [
    { id: "claim-only", score: 0.9, offset: 0, passageKey: "claim:claim-password" },
  ]);
  expect(hits).toHaveLength(1);
  expect(hits[0]?.hit.excerpt).toContain("resetting login credentials");
  expect(hits[0]?.hit.citations.map((entry) => entry.quote)).toEqual([CLAIM_QUOTE]);
});
