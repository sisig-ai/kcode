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
