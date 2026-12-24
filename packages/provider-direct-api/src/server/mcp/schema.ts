const SCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);
const SCHEMA_ARRAY_KEYWORDS: ReadonlySet<string> = new Set([
  "allOf",
  "anyOf",
  "oneOf",
  "prefixItems",
]);
const SCHEMA_SINGLE_KEYWORDS: ReadonlySet<string> = new Set([
  "additionalProperties",
  "unevaluatedProperties",
  "propertyNames",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "unevaluatedItems",
  "contentSchema",
]);
const DROPPED_KEYWORDS: ReadonlySet<string> = new Set(["$schema", "$id"]);
const ROOT_STRUCTURAL_KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  "properties",
  "required",
  "allOf",
  "anyOf",
  "oneOf",
  "$ref",
  "$schema",
  "$id",
  "$defs",
  "definitions",
]);
// OpenAI refuses enum and not at the root of a tool schema; nested keywords stay.
const ROOT_SKIPPED_KEYWORDS: ReadonlySet<string> = new Set([
  ...ROOT_STRUCTURAL_KEYWORDS,
  "enum",
  "not",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const cloneValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.filter((item) => item !== undefined).map(cloneValue);
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== undefined) result[key] = cloneValue(item);
    }
    return result;
  }
  return value;
};

const normalizeSchemaKeywords = (
  schema: Record<string, unknown>,
  skip: ReadonlySet<string> = new Set(),
): Record<string, unknown> => {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (value === undefined || DROPPED_KEYWORDS.has(key) || skip.has(key)) continue;
    if (SCHEMA_MAP_KEYWORDS.has(key)) {
      if (isRecord(value)) {
        const map: Record<string, unknown> = {};
        for (const [name, entry] of Object.entries(value)) {
          if (entry !== undefined) map[name] = normalizeNested(entry);
        }
        result[key] = map;
      } else {
        result[key] = cloneValue(value);
      }
      continue;
    }
    if (SCHEMA_ARRAY_KEYWORDS.has(key)) {
      result[key] = Array.isArray(value)
        ? value.filter((item) => item !== undefined).map(normalizeNested)
        : cloneValue(value);
      continue;
    }
    if (key === "items" || SCHEMA_SINGLE_KEYWORDS.has(key)) {
      result[key] = Array.isArray(value)
        ? value.filter((item) => item !== undefined).map(normalizeNested)
        : normalizeNested(value);
      continue;
    }
    if (key === "dependencies" && isRecord(value)) {
      const dependencies: Record<string, unknown> = {};
      for (const [name, entry] of Object.entries(value)) {
        if (entry === undefined) continue;
        dependencies[name] = Array.isArray(entry) ? cloneValue(entry) : normalizeNested(entry);
      }
      result[key] = dependencies;
      continue;
    }
    result[key] = cloneValue(value);
  }
  const type = result.type;
  const isArrayType = type === "array" || (Array.isArray(type) && type.includes("array"));
  if (isArrayType && !Object.prototype.hasOwnProperty.call(result, "items")) {
    result.items = {};
  }
  return result;
};

const normalizeNested = (value: unknown): unknown => {
  if (typeof value === "boolean") return value;
  if (isRecord(value)) return normalizeSchemaKeywords(value);
  return cloneValue(value);
};

const isSchemaRecord = (value: unknown): value is Record<string, unknown> => isRecord(value);

interface RootShape {
  readonly properties: Record<string, unknown>;
  readonly required: ReadonlyArray<string>;
  readonly other: Record<string, unknown>;
}

const lookupPointer = (root: Record<string, unknown>, ref: string): unknown => {
  if (!ref.startsWith("#/")) return undefined;
  let current: unknown = root;
  for (const segment of ref.slice(2).split("/")) {
    const key = segment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
};

const resolveRef = (
  schema: Record<string, unknown>,
  root: Record<string, unknown>,
  seen: ReadonlySet<string>,
): Record<string, unknown> => {
  const ref = schema.$ref;
  if (
    typeof ref !== "string" ||
    (!ref.startsWith("#/$defs/") && !ref.startsWith("#/definitions/"))
  ) {
    return schema;
  }
  if (seen.has(ref)) {
    const { $ref: _ref, ...rest } = schema;
    return rest;
  }
  const target = lookupPointer(root, ref);
  if (!isRecord(target)) {
    const { $ref: _ref, ...rest } = schema;
    return rest;
  }
  const nextSeen = new Set(seen);
  nextSeen.add(ref);
  const resolvedTarget = resolveRef(target, root, nextSeen);
  const { $ref: _ref, ...rest } = schema;
  return { ...resolvedTarget, ...rest };
};

const propertySchema = (value: unknown): unknown =>
  isRecord(value) || typeof value === "boolean" ? normalizeNested(value) : cloneValue(value);

const mergeProperties = (
  target: Record<string, unknown>,
  source: Record<string, unknown>,
): void => {
  for (const [name, value] of Object.entries(source)) {
    const existing = Object.hasOwn(target, name) ? target[name] : undefined;
    if (existing === undefined) {
      target[name] = value;
      continue;
    }
    if (JSON.stringify(existing) === JSON.stringify(value)) continue;
    const existingOptions =
      isRecord(existing) && Array.isArray(existing.anyOf) && Object.keys(existing).length === 1
        ? existing.anyOf
        : [existing];
    target[name] = { anyOf: [...existingOptions, value] };
  }
};

const requiredList = (value: unknown): ReadonlyArray<string> =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

const unionRequired = (
  left: ReadonlyArray<string>,
  right: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const merged = new Set(left);
  for (const name of right) merged.add(name);
  return [...merged];
};

const intersectRequired = (lists: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> => {
  if (lists.length === 0) return [];
  const first = lists[0]!;
  return first.filter((name) => lists.every((list) => list.includes(name)));
};

const shapeOf = (
  input: Record<string, unknown>,
  root: Record<string, unknown>,
  seen: ReadonlySet<string>,
  ancestors: ReadonlySet<Record<string, unknown>>,
): RootShape => {
  if (ancestors.has(input)) {
    return { properties: {}, required: [], other: {} };
  }
  const schema = resolveRef(input, root, seen);
  if (ancestors.has(schema)) {
    return { properties: {}, required: [], other: {} };
  }
  const nextAncestors = new Set(ancestors);
  nextAncestors.add(input);
  nextAncestors.add(schema);

  const properties: Record<string, unknown> = {};
  if (isRecord(schema.properties)) {
    for (const [name, value] of Object.entries(schema.properties)) {
      if (value !== undefined) properties[name] = propertySchema(value);
    }
  }
  let required = requiredList(schema.required);
  const other = normalizeSchemaKeywords(schema, ROOT_SKIPPED_KEYWORDS);

  const allOf = Array.isArray(schema.allOf) ? schema.allOf : [];
  for (const branch of allOf) {
    if (!isSchemaRecord(branch)) continue;
    const shape = shapeOf(branch, root, seen, nextAncestors);
    mergeProperties(properties, shape.properties);
    required = unionRequired(required, shape.required);
  }

  let anyOfRequired: ReadonlyArray<string> | undefined;
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = Array.isArray(schema[key]) ? schema[key] : [];
    if (branches.length === 0) continue;
    const shapes: Array<RootShape> = [];
    for (const branch of branches) {
      if (!isSchemaRecord(branch)) {
        shapes.push({ properties: {}, required: [], other: {} });
        continue;
      }
      shapes.push(shapeOf(branch, root, seen, nextAncestors));
    }
    for (const shape of shapes) mergeProperties(properties, shape.properties);
    const intersection = intersectRequired(shapes.map((shape) => shape.required));
    anyOfRequired =
      anyOfRequired === undefined ? intersection : intersectRequired([anyOfRequired, intersection]);
  }
  if (anyOfRequired !== undefined) required = unionRequired(required, anyOfRequired);

  return { properties, required, other };
};

const collectNestedRefs = (value: unknown, refs: { defs: boolean; definitions: boolean }): void => {
  if (Array.isArray(value)) {
    for (const item of value) collectNestedRefs(item, refs);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (key === "$ref" && typeof item === "string") {
      if (item.startsWith("#/$defs/")) refs.defs = true;
      if (item.startsWith("#/definitions/")) refs.definitions = true;
    } else {
      collectNestedRefs(item, refs);
    }
  }
};

const normalizeDefinitions = (value: unknown): Record<string, unknown> | undefined => {
  if (!isRecord(value)) return undefined;
  const result: Record<string, unknown> = {};
  for (const [name, definition] of Object.entries(value)) {
    if (definition !== undefined) result[name] = normalizeNested(definition);
  }
  return result;
};

export const normalizeToolSchema = (schema: unknown): Record<string, unknown> => {
  if (!isRecord(schema)) return { type: "object", properties: {} };

  const shape = shapeOf(schema, schema, new Set(), new Set());
  const result: Record<string, unknown> = {
    ...shape.other,
    type: "object",
    properties: shape.properties,
  };
  if (shape.required.length > 0) result.required = shape.required;

  const refs = { defs: false, definitions: false };
  collectNestedRefs(result, refs);
  let defs: Record<string, unknown> | undefined;
  let definitions: Record<string, unknown> | undefined;
  let scannedDefs = false;
  let scannedDefinitions = false;
  let progress = true;
  while (progress) {
    progress = false;
    if (refs.defs && !scannedDefs) {
      scannedDefs = true;
      progress = true;
      defs = normalizeDefinitions(schema.$defs);
      if (defs !== undefined) collectNestedRefs(defs, refs);
    }
    if (refs.definitions && !scannedDefinitions) {
      scannedDefinitions = true;
      progress = true;
      definitions = normalizeDefinitions(schema.definitions);
      if (definitions !== undefined) collectNestedRefs(definitions, refs);
    }
  }
  if (refs.defs && defs !== undefined) result.$defs = defs;
  if (refs.definitions && definitions !== undefined) result.definitions = definitions;
  return result;
};
