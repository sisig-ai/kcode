import { assert, it } from "@effect/vitest";

import {
  DEFAULT_WIKI_RULES,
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
