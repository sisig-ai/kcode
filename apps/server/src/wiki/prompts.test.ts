import { assert, it } from "@effect/vitest";

import {
  DEFAULT_WIKI_RULES,
  MAX_PROMPT_BYTES,
  extractFirstJsonObject,
  extractPrompt,
  parseExtractReply,
  weavePrompt,
} from "./prompts.ts";

it("pins the default wiki rules text", () => {
  const lines = DEFAULT_WIKI_RULES.split("\n");
  assert.equal(lines[0], "# Wiki rules for this Suite");
  assert.include(lines, "overview      one page: what this Suite is for and where the work stands");
  assert.include(lines, "architecture  how a part of the system works");
  assert.include(lines, "## Sources to skip");
  assert.equal(lines[lines.length - 1], "(Artifact names, one per line)");
});

it("extracts the first balanced JSON object from prose", () => {
  assert.equal(extractFirstJsonObject('pre {"a":{"b":1}} post'), '{"a":{"b":1}}');
  assert.equal(extractFirstJsonObject('{"text":"a } brace"}'), '{"text":"a } brace"}');
  assert.isNull(extractFirstJsonObject("no object here"));
});

it("builds an extract prompt with delimited units and the reply shape", () => {
  const prompt = extractPrompt({
    units: [
      { id: "u1", kind: "memory", ref: "memory:1", path: "Plan", text: "Unit text." },
      { id: "u2", kind: "report", ref: "report:2", path: null, text: "Report text." },
    ],
    indexMarkdown: "# Index",
    rules: DEFAULT_WIKI_RULES,
  });
  assert.include(prompt, '<unit id="u1" kind="memory" ref="memory:1" path="Plan">');
  assert.include(prompt, '<unit id="u2" kind="report" ref="report:2">');
  assert.include(prompt, "Return exactly one JSON object");
  assert.include(prompt, '"nothingDurable":true');
  assert.include(prompt, "12 to 300 characters");
});

it("parses an extract reply inside a json fence", () => {
  const reply = [
    "Here you go:",
    "```json",
    JSON.stringify({
      units: [
        {
          unit: "u1",
          claims: [{ text: "A claim.", quote: "Unit text is long.", target: "alpha" }],
        },
        { unit: "u2", nothingDurable: true },
      ],
    }),
    "```",
  ].join("\n");
  const result = parseExtractReply(reply, ["u1", "u2"]);
  assert.isTrue(result.ok);
  if (!result.ok) return;
  assert.equal(result.units.size, 2);
  const first = result.units.get("u1");
  assert.isDefined(first);
  assert.isTrue(first !== undefined && "claims" in first);
});

it("rejects a reply that misses a unit or names an unknown one", () => {
  const missing = parseExtractReply(JSON.stringify({ units: [{ unit: "u1", claims: [] }] }), [
    "u1",
    "u2",
  ]);
  assert.isFalse(missing.ok);
  if (missing.ok) return;
  assert.include(missing.problem, "missing unit u2");

  const unknown = parseExtractReply(JSON.stringify({ units: [{ unit: "u3", claims: [] }] }), [
    "u1",
    "u2",
  ]);
  assert.isFalse(unknown.ok);
  if (unknown.ok) return;
  assert.include(unknown.problem, "unknown unit u3");
});

it("rejects claims with the wrong shape", () => {
  const result = parseExtractReply(
    JSON.stringify({ units: [{ unit: "u1", claims: [{ text: 42, quote: "x" }] }] }),
    ["u1"],
  );
  assert.isFalse(result.ok);
  if (result.ok) return;
  assert.include(result.problem, "text and quote");
});

it("omits owner style guidance for empty or whitespace-only custom instructions", () => {
  const extractInput = {
    units: [{ id: "u1", kind: "memory" as const, ref: "memory:1", path: null, text: "Unit text." }],
    indexMarkdown: "# Index",
    rules: DEFAULT_WIKI_RULES,
  };
  const baseExtract = extractPrompt(extractInput);
  for (const customInstructions of ["", "   \n\t  "]) {
    assert.equal(extractPrompt({ ...extractInput, customInstructions }), baseExtract);
  }

  const weaveInput = {
    page: null,
    newPage: { slug: "overview", title: "Overview", category: "overview" },
    pending: [
      {
        label: "c1",
        text: "A claim.",
        quote: "A long enough quote.",
        sourceKind: "memory" as const,
        sourceOrigin: "member" as const,
        sourceAt: "2026-01-01T00:00:00Z",
      },
    ],
    ownerEntries: [{ key: "deploy", text: "Deploy on Fridays." }],
    indexMarkdown: "# Index",
    rules: DEFAULT_WIKI_RULES,
  };
  const baseWeave = weavePrompt(weaveInput);
  for (const customInstructions of ["", "   \n\t  "]) {
    assert.equal(weavePrompt({ ...weaveInput, customInstructions }), baseWeave);
  }
});

it("adds owner style guidance after Suite rules and before the reply format", () => {
  const extract = extractPrompt({
    units: [{ id: "u1", kind: "memory", ref: "memory:1", path: null, text: "Unit text." }],
    indexMarkdown: "# Index",
    rules: DEFAULT_WIKI_RULES,
    customInstructions: "  Prefer short headings focused on decisions.  ",
  });
  const rulesAt = extract.indexOf("## Suite rules");
  const guidanceAt = extract.indexOf("## Owner style guidance");
  const replyAt = extract.indexOf("## Reply format");
  assert.isAbove(guidanceAt, rulesAt);
  assert.isAbove(replyAt, guidanceAt);
  assert.include(extract, "Prefer short headings focused on decisions.");
  assert.notInclude(extract, "  Prefer short headings focused on decisions.  ");
  assert.include(
    extract,
    '"quote" must be copied character for character from that unit, 12 to 300 characters.',
  );
  assert.include(extract, "Return exactly one JSON object");

  const weave = weavePrompt({
    page: null,
    newPage: { slug: "overview", title: "Overview", category: "overview" },
    pending: [
      {
        label: "c1",
        text: "A claim.",
        quote: "A long enough quote.",
        sourceKind: "memory",
        sourceOrigin: "member",
        sourceAt: "2026-01-01T00:00:00Z",
      },
    ],
    ownerEntries: [{ key: "deploy", text: "Deploy on Fridays." }],
    indexMarkdown: "# Index",
    rules: DEFAULT_WIKI_RULES,
    customInstructions: "  Prefer short headings focused on decisions.  ",
  });
  assert.isAbove(weave.indexOf("## Owner style guidance"), weave.indexOf("## Suite rules"));
  assert.isAbove(weave.indexOf("## Reply format"), weave.indexOf("## Owner style guidance"));
  assert.include(weave, "Prefer short headings focused on decisions.");
  assert.include(weave, "Return exactly one JSON object");
  assert.include(weave, "## Owner entries (never contradict these)");
});

it("builds a weave prompt that requires markers and protects standing orders", () => {
  const prompt = weavePrompt({
    page: {
      slug: "overview",
      title: "Overview",
      category: "overview",
      body: "# Overview\n\nBody.",
      revision: 4,
    },
    pending: [
      {
        label: "c1",
        text: "A claim.",
        quote: "A long enough quote.",
        sourceKind: "memory",
        sourceOrigin: "member",
        sourceAt: "2026-01-01T00:00:00Z",
      },
    ],
    ownerEntries: [{ key: "deploy", text: "Deploy on Fridays." }],
    indexMarkdown: "# Index",
    rules: DEFAULT_WIKI_RULES,
  });
  assert.include(prompt, "baseRevision");
  assert.include(prompt, "[^c1]");
  assert.include(prompt, "standing-orders");
  assert.include(prompt, "Deploy on Fridays.");
  assert.include(prompt, '"uses":[{"marker":"c1","claim":"c1"}]');
});

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

it("caps extract prompts at 32 units and the UTF-8 budget", () => {
  const units = Array.from({ length: 40 }, (_, index) => ({
    id: `u${index + 1}`,
    kind: "memory" as const,
    ref: `fact-${index + 1}`,
    path: index % 2 === 0 ? null : `Section ${index}`,
    text: `Durable deploy fact ${index + 1} ${"😀".repeat(1200)}`,
  }));
  const indexMarkdown = [
    "# Index",
    ...Array.from(
      { length: 120 },
      (_, index) =>
        `- [[page-${index}|Page ${index}]]: ${index === 77 ? "Deploy notes for the suite." : "General notes."}`,
    ),
  ].join("\n");
  const prompt = extractPrompt({
    units,
    indexMarkdown,
    rules: `${DEFAULT_WIKI_RULES}\n${"rule ".repeat(5000)}`,
    customInstructions: `Prefer deploy pages. ${"😀".repeat(2000)}`,
  });
  assert.isAtMost(utf8Bytes(prompt), MAX_PROMPT_BYTES - 512);
  assert.lengthOf([...prompt.matchAll(/<unit id="u\d+"/g)], 32);
  assert.include(prompt, "Reply with at most 16384 UTF-8 bytes");
  assert.include(prompt, "[[page-77|Page 77]]");
});

it("caps weave prompts and keeps the relevant owner entry", () => {
  const owners = Array.from({ length: 40 }, (_, index) => ({
    key: `owner-${index}`,
    text: `Owner note ${index} ${"x".repeat(600)}`,
  }));
  owners.push({ key: "deploy", text: "Deploy on Fridays." });
  const pending = Array.from({ length: 20 }, (_, index) => ({
    label: `c${index + 1}`,
    text: `Deploy claim ${index + 1}.`,
    quote: `Deploy quote ${index + 1} is long enough.`,
    sourceKind: "memory" as const,
    sourceOrigin: "member" as const,
    sourceAt: "2026-01-01T00:00:00Z",
  }));
  const pageBody = `## Big\n\n${"y".repeat(30_000)}\n\n## Small\n\nSmall body.`;
  const prompt = weavePrompt({
    page: {
      slug: "overview",
      title: "Overview",
      category: "overview",
      body: pageBody,
      revision: 2,
    },
    pending,
    ownerEntries: owners,
    indexMarkdown: "# Index\n- [[deploy|Deploy]]: How deploy works.",
    rules: `${DEFAULT_WIKI_RULES}\n${"rule ".repeat(5000)}`,
    customInstructions: `Prefer deploy. ${"😀".repeat(2000)}`,
  });
  assert.isAtMost(utf8Bytes(prompt), MAX_PROMPT_BYTES - 512);
  assert.include(prompt, "Deploy on Fridays.");
  assert.include(prompt, "## Big");
  assert.include(prompt, "## Small\n\nSmall body.");
  assert.include(prompt, "[...]");
  assert.include(prompt, "Reply with at most 16384 UTF-8 bytes");
  assert.lengthOf([...prompt.matchAll(/^\[\^c\d+\] \(/gm)], 12);
});
