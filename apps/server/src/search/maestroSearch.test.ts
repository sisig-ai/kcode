import { OrchestratorMcpFailure, ProjectId, SuiteId, ThreadId, type Suite } from "@kcode/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { fuse } from "./fusion.ts";
import {
  clampMaestroSearchLimit,
  searchMaestro,
  type MaestroSearchDeps,
  type MaestroThreadHit,
  type SuiteSearchHit,
} from "./maestroSearch.ts";

const suite = (id: string, slug: string, title: string, archivedAt: string | null = null): Suite =>
  ({ id: SuiteId.make(id), slug, title, archivedAt }) as unknown as Suite;

const alpha = suite("suite-alpha", "alpha", "Alpha");
const beta = suite("suite-beta", "beta", "Beta");
const gamma = suite("suite-gamma", "gamma", "Gamma", "2026-01-01T00:00:00.000Z");

const projectId = ProjectId.make("project:ordinary");
const threadHit = (input: {
  readonly id: string;
  readonly title: string;
  readonly score: number;
  readonly suiteId?: string;
  readonly snippet?: string;
}): MaestroThreadHit => ({
  threadId: ThreadId.make(input.id),
  projectId,
  title: input.title,
  source: "title",
  ...(input.snippet === undefined ? {} : { snippet: input.snippet }),
  score: input.score,
  ...(input.suiteId === undefined ? {} : { suiteId: input.suiteId }),
});

interface SuiteCall {
  readonly suiteId: string;
  readonly domain: string;
  readonly query: string;
  readonly limit: number;
}

interface ThreadCall {
  readonly query: string;
  readonly limit: number;
  readonly scope: { readonly kind: "maestro"; readonly suiteId?: string };
}

const fusedHits = (
  lexical: readonly string[],
  semantic: ReadonlyArray<{ readonly id: string; readonly score: number }>,
): ReadonlyArray<SuiteSearchHit> =>
  fuse(lexical, semantic, 50).map((hit) => ({
    id: hit.id,
    ref: hit.id,
    snippet: hit.id,
    score: hit.score,
  }));

const makeDeps = (
  input: {
    readonly suiteHits?: Readonly<Record<string, ReadonlyArray<SuiteSearchHit>>>;
    readonly suites?: ReadonlyArray<Suite>;
    readonly threads?: ReadonlyArray<MaestroThreadHit>;
    readonly respectThreadFilter?: boolean;
    readonly suiteFailure?: OrchestratorMcpFailure;
  } = {},
) => {
  const suiteCalls: Array<SuiteCall> = [];
  const threadCalls: Array<ThreadCall> = [];
  const allSuites: ReadonlyArray<Suite> = input.suites ?? [alpha, beta, gamma];
  const threads = input.threads ?? [
    threadHit({ id: "thread:unsuited", title: "Quokka unsuited", score: 6 }),
    threadHit({
      id: "thread:alpha",
      title: "Quokka alpha",
      score: 1,
      suiteId: "suite-alpha",
      snippet: "alpha thread quokka",
    }),
    threadHit({
      id: "thread:beta",
      title: "Quokka beta",
      score: 9,
      suiteId: "suite-beta",
    }),
  ];
  const suiteData: Readonly<Record<string, ReadonlyArray<SuiteSearchHit>>> = input.suiteHits ?? {
    "suite-alpha:memory": [
      { id: "m-alpha-1", ref: "key-one", snippet: "alpha memory quokka", score: 2 },
      { id: "m-alpha-2", ref: "key-two", snippet: "alpha second memory", score: 1 },
    ],
    "suite-beta:memory": [
      { id: "m-beta-1", ref: "key-three", snippet: "beta memory quokka", score: 3 },
    ],
    "suite-alpha:artifact": [
      { id: "plan.md", ref: "plan.md", snippet: "artifact quokka plan", score: 5 },
    ],
    "suite-alpha:wiki": [
      { id: "merge-policy", ref: "merge-policy", snippet: "wiki quokka policy", score: 4 },
    ],
    "suite-beta:kanban": [
      { id: "card-beta-1", ref: "BE-001", snippet: "kanban quokka card", score: 0.5 },
    ],
  };
  const deps: MaestroSearchDeps<never> = {
    listSuites: () => Effect.succeed(allSuites),
    resolveSuite: (ref) => {
      const found = allSuites.find(
        (candidate) => candidate.slug === ref || String(candidate.id) === ref,
      );
      return found === undefined
        ? Effect.fail(
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: `No Suite matches "${ref}".`,
            }),
          )
        : Effect.succeed(found);
    },
    searchSuite: (call) => {
      suiteCalls.push(call);
      if (input.suiteFailure !== undefined) return Effect.fail(input.suiteFailure);
      return Effect.succeed(suiteData[`${call.suiteId}:${call.domain}`] ?? []);
    },
    searchThreads: (call) => {
      threadCalls.push(call);
      const filtered =
        input.respectThreadFilter === false || call.scope.suiteId === undefined
          ? threads
          : threads.filter((hit) => hit.suiteId === call.scope.suiteId);
      return Effect.succeed(filtered);
    },
    threadLink: (hit) => `link:${hit.threadId}:${hit.title}`,
  };
  return { deps, suiteCalls, threadCalls };
};

it.effect("merges all five domains with a representative first page", () =>
  Effect.gen(function* () {
    const { deps, suiteCalls } = makeDeps();
    const hits = yield* searchMaestro({ query: "quokka" }, deps);

    expect(new Set(hits.map((hit) => hit.sourceType))).toEqual(
      new Set(["memory", "artifact", "wiki", "kanban", "thread"]),
    );
    expect(hits.slice(0, 5).map((hit) => hit.sourceType)).toEqual([
      "memory",
      "artifact",
      "wiki",
      "kanban",
      "thread",
    ]);
    const memory = hits.find((hit) => hit.sourceType === "memory");
    expect(memory).toMatchObject({ id: "m-beta-1", suite: { slug: "beta" } });
    const unsuited = hits.find((hit) => hit.id === "thread:unsuited");
    expect(unsuited).toMatchObject({
      sourceType: "thread",
      ref: "Quokka unsuited",
      link: "link:thread:unsuited:Quokka unsuited",
    });
    expect(unsuited && "suite" in unsuited).toBe(false);
    const alphaThread = hits.find((hit) => hit.id === "thread:alpha");
    expect(alphaThread).toMatchObject({ suite: { slug: "alpha" }, snippet: "alpha thread quokka" });
    // The archived Suite is never searched.
    expect(suiteCalls.some((call) => call.suiteId === "suite-gamma")).toBe(false);
    expect(suiteCalls.every((call) => call.query === "quokka" && call.limit === 20)).toBe(true);
  }),
);

it.effect("filters suites and threads to the named Suite", () =>
  Effect.gen(function* () {
    const { deps, suiteCalls, threadCalls } = makeDeps();
    const hits = yield* searchMaestro({ query: "quokka", suite: "alpha" }, deps);

    expect(suiteCalls.length).toBeGreaterThan(0);
    expect(suiteCalls.every((call) => call.suiteId === "suite-alpha")).toBe(true);
    expect(threadCalls).toEqual([
      { query: "quokka", limit: 20, scope: { kind: "maestro", suiteId: "suite-alpha" } },
    ]);
    expect(hits.every((hit) => hit.suite?.slug === "alpha")).toBe(true);
    expect(hits.map((hit) => hit.id)).toContain("thread:alpha");
    expect(hits.map((hit) => hit.id)).not.toContain("thread:beta");
    expect(hits.map((hit) => hit.id)).not.toContain("thread:unsuited");

    const archived = yield* searchMaestro({ query: "quokka", suite: "gamma" }, deps).pipe(
      Effect.exit,
    );
    expect(archived._tag).toBe("Failure");
    if (archived._tag === "Failure") {
      expect(String(archived.cause)).toContain("No Suite matches");
    }
  }),
);

it.effect("drops a foreign thread hit even when the peer returns one under a filter", () =>
  Effect.gen(function* () {
    const { deps } = makeDeps({ respectThreadFilter: false });
    const hits = yield* searchMaestro({ query: "quokka", suite: "alpha" }, deps);
    expect(hits.map((hit) => hit.id)).not.toContain("thread:beta");
    expect(hits.map((hit) => hit.id)).not.toContain("thread:unsuited");
  }),
);

it.effect("honors the domain filter and clamps the limit at both ends", () =>
  Effect.gen(function* () {
    expect(clampMaestroSearchLimit(undefined)).toBe(20);
    expect(clampMaestroSearchLimit(0)).toBe(1);
    expect(clampMaestroSearchLimit(7.9)).toBe(7);
    expect(clampMaestroSearchLimit(999)).toBe(50);
    expect(clampMaestroSearchLimit(Number.NaN)).toBe(20);

    const { deps, suiteCalls, threadCalls } = makeDeps();
    const hits = yield* searchMaestro(
      { query: "quokka", domains: ["wiki", "thread"], limit: 999 },
      deps,
    );
    expect(new Set(hits.map((hit) => hit.sourceType))).toEqual(new Set(["wiki", "thread"]));
    expect(suiteCalls.every((call) => call.domain === "wiki" && call.limit === 50)).toBe(true);
    expect(threadCalls.map((call) => call.limit)).toEqual([50]);

    const one = yield* searchMaestro({ query: "quokka", limit: 0 }, makeDeps().deps);
    expect(one).toHaveLength(1);
  }),
);

it.effect("bounds snippets and drops duplicate and non-finite hits", () =>
  Effect.gen(function* () {
    const long = "x".repeat(400);
    const { deps } = makeDeps({
      suiteHits: {
        "suite-alpha:memory": [
          { id: "m-long", ref: "key", snippet: long, score: 2 },
          { id: "m-long", ref: "key", snippet: long, score: 1 },
          { id: "m-nan", ref: "key", snippet: "broken score", score: Number.NaN },
        ],
      },
      threads: [],
    });
    const hits = yield* searchMaestro({ query: "quokka", domains: ["memory"] }, deps);
    expect(hits).toHaveLength(1);
    expect(hits[0]?.id).toBe("m-long");
    expect(hits[0]?.snippet).toHaveLength(300);
    expect(hits[0]?.snippet.endsWith("…")).toBe(true);
  }),
);

it.effect("falls back to the id when a peer hit carries no ref", () =>
  Effect.gen(function* () {
    const { deps } = makeDeps({
      suiteHits: {
        "suite-alpha:artifact": [
          { id: "plan.md", ref: undefined, snippet: "plan body", score: 1 } as never,
        ],
      },
      threads: [],
    });
    const hits = yield* searchMaestro({ query: "quokka", domains: ["artifact"] }, deps);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ id: "plan.md", ref: "plan.md" });
  }),
);

it.effect("surfaces a peer failure unchanged", () =>
  Effect.gen(function* () {
    const failure = new OrchestratorMcpFailure({
      code: "orchestration_error",
      message: "canonical store broke",
    });
    const { deps } = makeDeps({ suiteFailure: failure });
    const exit = yield* searchMaestro({ query: "quokka" }, deps).pipe(Effect.exit);
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      expect(String(exit.cause)).toContain("canonical store broke");
    }
  }),
);

it.effect("keeps the strongest semantic hit from a later Suite on a small page", () =>
  Effect.gen(function* () {
    const weakSuites = Array.from({ length: 20 }, (_, index) =>
      suite(
        `suite-a${String(index).padStart(2, "0")}`,
        `a${String(index).padStart(2, "0")}`,
        `A${index}`,
      ),
    );
    const target = suite("suite-z-target", "z-target", "Z target");
    const suiteHits: Record<string, ReadonlyArray<SuiteSearchHit>> = {};
    for (const weak of weakSuites) {
      suiteHits[`${String(weak.id)}:memory`] = fusedHits(
        [],
        [{ id: `weak-${weak.slug}`, score: 0.19 }],
      );
    }
    suiteHits[`${String(target.id)}:memory`] = fusedHits(
      [],
      [{ id: "strong-target", score: 0.95 }],
    );
    const { deps } = makeDeps({ suites: [...weakSuites, target], suiteHits, threads: [] });

    const page = yield* searchMaestro({ query: "quokka", domains: ["memory"], limit: 5 }, deps);
    expect(page[0]?.id).toBe("strong-target");
    expect(page[0]?.suite?.slug).toBe("z-target");

    const wider = yield* searchMaestro({ query: "quokka", domains: ["memory"], limit: 20 }, deps);
    expect(wider[0]?.id).toBe("strong-target");
    expect(wider.map((hit) => hit.id)).toContain("strong-target");
  }),
);

it.effect("puts a strong reader first on a small page even from a later slug", () =>
  Effect.gen(function* () {
    const aaa = suite("suite-aaa", "aaa", "Aaa");
    const zzz = suite("suite-zzz", "zzz", "Zzz");
    const { deps } = makeDeps({
      suites: [aaa, zzz],
      suiteHits: {
        "suite-aaa:memory": fusedHits([], [{ id: "weak-memory", score: 0.19 }]),
        "suite-zzz:artifact": fusedHits([], [{ id: "strong-reader", score: 0.95 }]),
      },
      threads: [],
    });
    const hits = yield* searchMaestro(
      { query: "quokka", domains: ["memory", "artifact"], limit: 1 },
      deps,
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      id: "strong-reader",
      sourceType: "artifact",
      suite: { slug: "zzz" },
    });
  }),
);

it.effect("keeps a lexical exact ahead of a strong semantic reader on a small page", () =>
  Effect.gen(function* () {
    const aaa = suite("suite-aaa", "aaa", "Aaa");
    const zzz = suite("suite-zzz", "zzz", "Zzz");
    const { deps } = makeDeps({
      suites: [aaa, zzz],
      suiteHits: {
        "suite-aaa:memory": fusedHits(["exact-memory"], []),
        "suite-zzz:artifact": fusedHits([], [{ id: "strong-reader", score: 0.95 }]),
      },
      threads: [],
    });
    const hits = yield* searchMaestro(
      { query: "quokka", domains: ["memory", "artifact"], limit: 1 },
      deps,
    );
    expect(hits[0]).toMatchObject({ id: "exact-memory", sourceType: "memory" });
  }),
);

it.effect("keeps tied representatives in domain order on a small page", () =>
  Effect.gen(function* () {
    const { deps } = makeDeps({
      suiteHits: {
        "suite-alpha:memory": fusedHits([], [{ id: "weak-memory", score: 0.19 }]),
        "suite-beta:artifact": fusedHits([], [{ id: "weak-artifact", score: 0.19 }]),
      },
      threads: [],
    });
    const hits = yield* searchMaestro(
      { query: "quokka", domains: ["memory", "artifact"], limit: 1 },
      deps,
    );
    expect(hits[0]?.id).toBe("weak-memory");
  }),
);

it.effect("keeps owner memory ahead of later hits from the same Suite", () =>
  Effect.gen(function* () {
    const { deps } = makeDeps({
      suiteHits: {
        "suite-alpha:memory": [
          { id: "owner-key", ref: "owner-key", snippet: "owner memory", score: 0.2 },
          { id: "member-key", ref: "member-key", snippet: "member memory", score: 0.9 },
        ],
        "suite-beta:memory": [
          { id: "beta-key", ref: "beta-key", snippet: "beta memory", score: 0.5 },
        ],
      },
      threads: [],
    });
    const hits = yield* searchMaestro({ query: "quokka", domains: ["memory"], limit: 10 }, deps);
    const ids = hits.map((hit) => hit.id);
    expect(ids).toEqual(["beta-key", "owner-key", "member-key"]);
    expect(ids.indexOf("owner-key")).toBeLessThan(ids.indexOf("member-key"));
  }),
);
