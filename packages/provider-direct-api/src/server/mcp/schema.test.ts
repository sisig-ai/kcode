import { assert, describe, it } from "@effect/vitest";

import { mcpToolName } from "./names.ts";
import { normalizeToolSchema } from "./schema.ts";

describe("mcpToolName", () => {
  it("keeps a short valid name unchanged", () => {
    assert.equal(mcpToolName("docs", "read_page"), "mcp__docs__read_page");
  });

  it("keeps a valid name of exactly 64 characters unchanged", () => {
    const server = "a".repeat(54);
    const tool = "b".repeat(3);
    const name = `mcp__${server}__${tool}`;
    assert.equal(name.length, 64);
    assert.equal(mcpToolName(server, tool), name);
  });

  it("replaces invalid characters and adds a stable hash suffix", () => {
    const first = mcpToolName("my server", "get/item.v2");
    const second = mcpToolName("my server", "get/item.v2");
    assert.equal(first, second);
    assert.match(first, /^mcp__my_server__get_item_v2_[0-9a-f]{8}$/);
    assert.notEqual(first, mcpToolName("my server", "get/item.v3"));
  });

  it("cuts a long name to 64 characters with a stable unique suffix", () => {
    const longServer = "server".repeat(20);
    const longTool = "tool".repeat(20);
    const first = mcpToolName(longServer, longTool);
    const other = mcpToolName(longServer, `${longTool}x`);
    assert.equal(first.length, 64);
    assert.equal(other.length, 64);
    assert.match(first, /_[0-9a-f]{8}$/);
    assert.equal(first, mcpToolName(longServer, longTool));
    assert.notEqual(first, other);
    assert.isTrue(first.startsWith("mcp__server"));
  });
});

describe("normalizeToolSchema", () => {
  it("gives an empty object schema for a non-object input", () => {
    for (const input of [null, undefined, true, false, 42, "text", []]) {
      assert.deepEqual(normalizeToolSchema(input), { type: "object", properties: {} });
    }
  });

  it("always returns an object schema with properties and adds missing properties", () => {
    assert.deepEqual(normalizeToolSchema({ description: "No properties" }), {
      type: "object",
      description: "No properties",
      properties: {},
    });
    assert.deepEqual(
      normalizeToolSchema({ type: "string", properties: { a: { type: "string" } } }),
      {
        type: "object",
        properties: { a: { type: "string" } },
      },
    );
  });

  it("drops $schema and $id at every level", () => {
    const normalized = normalizeToolSchema({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      $id: "https://example.test/schema",
      type: "object",
      properties: {
        nested: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          $id: "nested",
          type: "object",
          properties: { a: { type: "string" } },
        },
      },
    });
    assert.deepEqual(normalized, {
      type: "object",
      properties: {
        nested: {
          type: "object",
          properties: { a: { type: "string" } },
        },
      },
    });
  });

  it("inlines a root $ref and keeps $defs only when a nested ref uses them", () => {
    assert.deepEqual(
      normalizeToolSchema({
        $ref: "#/$defs/Args",
        $defs: {
          Args: { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
        },
      }),
      { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
    );

    const normalized = normalizeToolSchema({
      definitions: {
        Args: {
          type: "object",
          properties: { path: { $ref: "#/definitions/Path" } },
          required: ["path"],
        },
        Path: { type: "string", $id: "path" },
      },
      $ref: "#/definitions/Args",
    });
    assert.deepEqual(normalized, {
      type: "object",
      properties: { path: { $ref: "#/definitions/Path" } },
      required: ["path"],
      definitions: {
        Args: {
          type: "object",
          properties: { path: { $ref: "#/definitions/Path" } },
          required: ["path"],
        },
        Path: { type: "string" },
      },
    });

    assert.deepEqual(
      normalizeToolSchema({
        $ref: "#/$defs/Args",
        $defs: {
          Args: { type: "object", properties: { path: { $ref: "#/$defs/Path" } } },
          Path: { type: "string", $schema: "https://example.test/schema" },
        },
      }),
      {
        type: "object",
        properties: { path: { $ref: "#/$defs/Path" } },
        $defs: {
          Args: { type: "object", properties: { path: { $ref: "#/$defs/Path" } } },
          Path: { type: "string" },
        },
      },
    );
  });

  it("keeps maps referenced through another definitions map", () => {
    assert.deepEqual(
      normalizeToolSchema({
        type: "object",
        properties: { a: { $ref: "#/definitions/A" } },
        definitions: { A: { type: "string", $ref: "#/$defs/B" } },
        $defs: { B: { type: "number", description: "B" } },
      }),
      {
        type: "object",
        properties: { a: { $ref: "#/definitions/A" } },
        definitions: { A: { type: "string", $ref: "#/$defs/B" } },
        $defs: { B: { type: "number", description: "B" } },
      },
    );
  });

  it("merges root anyOf and oneOf properties and intersects required names", () => {
    const branches = [
      {
        type: "object",
        properties: { a: { type: "string" }, b: { type: "number" } },
        required: ["a", "b"],
      },
      {
        type: "object",
        properties: { a: { type: "string" }, c: { type: "boolean" } },
        required: ["a"],
      },
    ];
    for (const key of ["anyOf", "oneOf"] as const) {
      assert.deepEqual(normalizeToolSchema({ [key]: branches }), {
        type: "object",
        properties: {
          a: { type: "string" },
          b: { type: "number" },
          c: { type: "boolean" },
        },
        required: ["a"],
      });
    }
  });

  it("merges root allOf properties and unions required names", () => {
    assert.deepEqual(
      normalizeToolSchema({
        allOf: [
          { type: "object", properties: { a: { type: "string" } }, required: ["a"] },
          { type: "object", properties: { b: { type: "number" } }, required: ["b"] },
        ],
      }),
      {
        type: "object",
        properties: { a: { type: "string" }, b: { type: "number" } },
        required: ["a", "b"],
      },
    );
  });

  it("keeps nested true and empty schemas, and nested unions", () => {
    const nestedUnion = { anyOf: [{ type: "string" }, { type: "null" }] };
    assert.deepEqual(
      normalizeToolSchema({
        type: "object",
        properties: {
          anything: true,
          untyped: {},
          choice: nestedUnion,
        },
      }),
      {
        type: "object",
        properties: {
          anything: true,
          untyped: {},
          choice: nestedUnion,
        },
      },
    );
  });

  it("adds items to arrays without one and keeps existing items", () => {
    assert.deepEqual(
      normalizeToolSchema({
        type: "object",
        properties: {
          list: { type: "array" },
          typed: { type: "array", items: { type: "string" } },
          nested: { type: "array", items: { type: "array" } },
        },
      }),
      {
        type: "object",
        properties: {
          list: { type: "array", items: {} },
          typed: { type: "array", items: { type: "string" } },
          nested: { type: "array", items: { type: "array", items: {} } },
        },
      },
    );
  });

  it("drops root enum and not while keeping them nested", () => {
    assert.deepEqual(
      normalizeToolSchema({
        type: "object",
        enum: ["a"],
        not: { required: ["a"] },
        properties: {
          a: { type: "string", enum: ["x", "y"] },
          b: { not: { type: "null" } },
        },
      }),
      {
        type: "object",
        properties: {
          a: { type: "string", enum: ["x", "y"] },
          b: { not: { type: "null" } },
        },
      },
    );
  });

  it("merges properties named constructor and toString without inherited members", () => {
    const normalized = normalizeToolSchema({
      allOf: [
        {
          type: "object",
          properties: {
            constructor: { type: "string" },
            toString: { type: "string" },
          },
        },
        {
          type: "object",
          properties: {
            constructor: { type: "number" },
            toString: { type: "boolean" },
          },
        },
      ],
    });
    assert.deepEqual(normalized, {
      type: "object",
      properties: {
        constructor: { anyOf: [{ type: "string" }, { type: "number" }] },
        toString: { anyOf: [{ type: "string" }, { type: "boolean" }] },
      },
    });
  });

  it("removes undefined and does not mutate the input", () => {
    const input = {
      type: "object",
      description: "A".repeat(500),
      properties: {
        a: { type: "string", description: undefined },
        b: undefined,
      },
      required: undefined,
    };
    const before = JSON.stringify(input);
    const normalized = normalizeToolSchema(input);
    assert.equal(JSON.stringify(input), before);
    assert.deepEqual(normalized, {
      type: "object",
      description: "A".repeat(500),
      properties: { a: { type: "string" } },
    });
    assert.notProperty(normalized.properties as Record<string, unknown>, "b");
    assert.notProperty(normalized, "required");
  });
});
