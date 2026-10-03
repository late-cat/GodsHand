/** A deliberately bounded, interpreted subset of JSON Schema. No refs or code generation. */
export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export interface JsonObject { [key: string]: JsonValue }
export interface JsonLimits { maxBytes: number; maxDepth: number; maxNodes: number }

export const NATIVE_JSON_LIMITS = {
  schema: { maxBytes: 16 * 1024, maxDepth: 16, maxNodes: 2_048 },
  input: { maxBytes: 64 * 1024, maxDepth: 16, maxNodes: 8_192 },
  output: { maxBytes: 64 * 1024, maxDepth: 16, maxNodes: 8_192 },
  annotations: { maxBytes: 2 * 1024, maxDepth: 4, maxNodes: 128 },
} as const satisfies Record<string, JsonLimits>;

const SCHEMA_MESSAGES = {
  INVALID_JSON: "Only finite, plain JSON data is accepted; accessors and cycles are rejected.",
  JSON_LIMIT: "JSON data exceeds its size, depth, or node limit.",
  UNSUPPORTED_SCHEMA: "Schema contains an unsupported keyword or dialect; references and unenforceable validation are rejected.",
  INVALID_SCHEMA: "Schema is invalid or exceeds the supported structural limits.",
  INVALID_INPUT: "Input does not satisfy the tool's supported JSON Schema.",
  VALIDATION_LIMIT: "Schema validation exceeded its bounded work budget.",
} as const;
const schemaErrorCodes = new WeakMap<object, keyof typeof SCHEMA_MESSAGES>();

export class NativeSchemaError extends Error {
  public constructor(public readonly code: keyof typeof SCHEMA_MESSAGES) {
    super(SCHEMA_MESSAGES[code]);
    this.name = "NativeSchemaError";
    schemaErrorCodes.set(this, code);
  }

  public static codeOf(error: unknown): keyof typeof SCHEMA_MESSAGES | undefined {
    // WeakMap lookup does not inspect a hostile thrown object's getters/prototype.
    return typeof error === "object" && error !== null ? schemaErrorCodes.get(error) : undefined;
  }
}

export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Copy before using page values. In particular, never invoke page toJSON/getters. */
export function copyBoundedJson(value: unknown, limits: JsonLimits): JsonValue {
  let bytes = 0;
  let nodes = 0;
  const ancestors = new WeakSet<object>();
  const encoder = new TextEncoder();
  const spend = (amount: number): void => {
    bytes += amount;
    if (bytes > limits.maxBytes) throw new NativeSchemaError("JSON_LIMIT");
  };
  const stringBytes = (text: string): void => {
    if (text.length > limits.maxBytes) throw new NativeSchemaError("JSON_LIMIT");
    spend(encoder.encode(JSON.stringify(text)).byteLength);
  };
  const visit = (item: unknown, depth: number): JsonValue => {
    if (++nodes > limits.maxNodes || depth > limits.maxDepth) throw new NativeSchemaError("JSON_LIMIT");
    if (item === null) { spend(4); return null; }
    if (typeof item === "boolean") { spend(item ? 4 : 5); return item; }
    if (typeof item === "string") { stringBytes(item); return item; }
    if (typeof item === "number" && Number.isFinite(item)) { spend(String(item).length); return item; }
    if (typeof item !== "object" || item === null) throw new NativeSchemaError("INVALID_JSON");
    if (ancestors.has(item)) throw new NativeSchemaError("INVALID_JSON");
    const array = Array.isArray(item);
    const prototype: unknown = Object.getPrototypeOf(item);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) {
      throw new NativeSchemaError("INVALID_JSON");
    }
    const keys = Reflect.ownKeys(item);
    if (keys.length > limits.maxNodes + 1) throw new NativeSchemaError("JSON_LIMIT");
    ancestors.add(item);
    spend(2);
    const readOwn = (key: string): unknown => {
      const property = Object.getOwnPropertyDescriptor(item, key);
      if (!property || !property.enumerable || !("value" in property)) throw new NativeSchemaError("INVALID_JSON");
      return property.value as unknown;
    };
    let result: JsonValue;
    if (array) {
      if (item.length > limits.maxNodes) throw new NativeSchemaError("JSON_LIMIT");
      // Dense arrays only, with no extra properties (including symbols/toJSON).
      if (keys.length !== item.length + 1) throw new NativeSchemaError("INVALID_JSON");
      const entries: JsonValue[] = [];
      for (let index = 0; index < item.length; index++) {
        if (index > 0) spend(1);
        entries.push(visit(readOwn(String(index)), depth + 1));
      }
      result = entries;
    } else {
      const record: JsonObject = Object.create(null) as JsonObject;
      let first = true;
      for (const key of keys) {
        if (typeof key !== "string") throw new NativeSchemaError("INVALID_JSON");
        if (!first) spend(1);
        first = false;
        stringBytes(key);
        spend(1);
        record[key] = visit(readOwn(key), depth + 1);
      }
      result = record;
    }
    ancestors.delete(item);
    return result;
  };
  try {
    return visit(value, 0);
  } catch (error) {
    // A proxy/accessor exception is never allowed to carry page values out.
    throw new NativeSchemaError(NativeSchemaError.codeOf(error) ?? "INVALID_JSON");
  }
}

/** Exact canonical serialization of already bounded JSON, used as a local fingerprint. */
export function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isJsonObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key]!)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const TYPES = new Set(["null", "boolean", "object", "array", "number", "integer", "string"]);
const KEYWORDS = new Set([
  "type", "properties", "required", "additionalProperties", "items", "minItems", "maxItems",
  "minProperties", "maxProperties", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
  "minLength", "maxLength", "enum", "const", "anyOf", "oneOf", "allOf",
  // These are annotations, never permissions or validation shortcuts.
  "title", "description", "default", "examples", "deprecated", "readOnly", "writeOnly", "$comment", "$schema",
]);
const DIALECTS = new Set([
  "https://json-schema.org/draft/2020-12/schema",
  "https://json-schema.org/draft/2019-09/schema",
  "http://json-schema.org/draft-07/schema#",
  "https://json-schema.org/draft-07/schema#",
]);

function invalidSchema(): never { throw new NativeSchemaError("INVALID_SCHEMA"); }

function checkSchema(schema: JsonValue, depth = 0): void {
  if (depth > 12) invalidSchema();
  if (typeof schema === "boolean") return;
  if (!isJsonObject(schema)) invalidSchema();
  for (const [key, value] of Object.entries(schema)) {
    // Reject all unknown keywords, not only $ref. E.g. pattern, format, not,
    // uniqueItems, dependentSchemas and unevaluatedProperties cannot slip through.
    if (!KEYWORDS.has(key)) throw new NativeSchemaError("UNSUPPORTED_SCHEMA");
    switch (key) {
      case "type": {
        const types = Array.isArray(value) ? value : [value];
        if (types.length === 0 || types.length > TYPES.size || new Set(types).size !== types.length ||
            types.some((type) => typeof type !== "string" || !TYPES.has(type))) invalidSchema();
        break;
      }
      case "properties":
        if (!isJsonObject(value) || Object.keys(value).length > 128) invalidSchema();
        for (const [name, child] of Object.entries(value)) {
          if (name.length > 256) invalidSchema();
          checkSchema(child, depth + 1);
        }
        break;
      case "required":
        if (!Array.isArray(value) || value.length > 128 || new Set(value).size !== value.length ||
            value.some((name) => typeof name !== "string" || name.length > 256)) invalidSchema();
        break;
      case "additionalProperties":
      case "items":
        checkSchema(value, depth + 1);
        break;
      case "minItems": case "maxItems": case "minProperties": case "maxProperties":
      case "minLength": case "maxLength":
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalidSchema();
        break;
      case "minimum": case "maximum": case "exclusiveMinimum": case "exclusiveMaximum":
        if (typeof value !== "number") invalidSchema();
        break;
      case "anyOf": case "oneOf": case "allOf":
        if (!Array.isArray(value) || value.length === 0 || value.length > 8) invalidSchema();
        for (const branch of value) checkSchema(branch, depth + 1);
        break;
      case "enum":
        if (!Array.isArray(value) || value.length === 0 || value.length > 128 ||
            new Set(value.map(canonicalJson)).size !== value.length) invalidSchema();
        break;
      case "$schema":
        if (typeof value !== "string" || !DIALECTS.has(value)) throw new NativeSchemaError("UNSUPPORTED_SCHEMA");
        break;
      case "title": case "description": case "$comment":
        if (typeof value !== "string") invalidSchema();
        break;
      case "deprecated": case "readOnly": case "writeOnly":
        if (typeof value !== "boolean") invalidSchema();
        break;
      case "examples":
        if (!Array.isArray(value)) invalidSchema();
        break;
      case "default": case "const":
        break;
    }
  }
}

export function parseToolSchema(value: unknown): JsonObject {
  const schema = copyBoundedJson(value, NATIVE_JSON_LIMITS.schema);
  if (!isJsonObject(schema)) invalidSchema();
  checkSchema(schema);
  return schema;
}

function matchesType(type: JsonValue, value: JsonValue): boolean {
  switch (type) {
    case "null": return value === null;
    case "boolean": return typeof value === "boolean";
    case "number": return typeof value === "number";
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "string": return typeof value === "string";
    case "array": return Array.isArray(value);
    case "object": return isJsonObject(value);
    default: return false;
  }
}

/** Validates every branch, then interprets constraints with a shared work budget. */
export function validateToolInput(rawSchema: unknown, rawInput: unknown): JsonObject {
  const schema = parseToolSchema(rawSchema);
  const input = copyBoundedJson(rawInput, NATIVE_JSON_LIMITS.input);
  if (!isJsonObject(input)) throw new NativeSchemaError("INVALID_INPUT");
  let steps = 0;
  const deadline = performance.now() + 200;
  const spend = (): void => {
    if (++steps > 100_000 || ((steps & 255) === 0 && performance.now() >= deadline)) {
      throw new NativeSchemaError("VALIDATION_LIMIT");
    }
  };
  const equal = (left: JsonValue, right: JsonValue): boolean => {
    spend();
    if (left === right) return true;
    if (Array.isArray(left)) {
      return Array.isArray(right) && left.length === right.length && left.every((value, index) => equal(value, right[index]!));
    }
    if (!isJsonObject(left) || !isJsonObject(right)) return false;
    const keys = Object.keys(left);
    return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && equal(left[key]!, right[key]!));
  };
  const matches = (rule: JsonValue, value: JsonValue): boolean => {
    spend();
    if (typeof rule === "boolean") return rule;
    // This cannot be reached with an unchecked schema.
    if (!isJsonObject(rule)) invalidSchema();
    if (rule.type !== undefined) {
      const types = Array.isArray(rule.type) ? rule.type : [rule.type];
      if (!types.some((type) => matchesType(type, value))) return false;
    }
    if (Object.hasOwn(rule, "const") && !equal(rule.const!, value)) return false;
    if (Array.isArray(rule.enum) && !rule.enum.some((choice) => equal(choice, value))) return false;
    if (Array.isArray(rule.allOf) && !rule.allOf.every((branch) => matches(branch, value))) return false;
    if (Array.isArray(rule.anyOf) && !rule.anyOf.some((branch) => matches(branch, value))) return false;
    if (Array.isArray(rule.oneOf)) {
      let matched = 0;
      for (const branch of rule.oneOf) {
        if (matches(branch, value) && ++matched > 1) return false;
      }
      if (matched !== 1) return false;
    }
    if (typeof value === "number") {
      if (typeof rule.minimum === "number" && value < rule.minimum) return false;
      if (typeof rule.maximum === "number" && value > rule.maximum) return false;
      if (typeof rule.exclusiveMinimum === "number" && value <= rule.exclusiveMinimum) return false;
      if (typeof rule.exclusiveMaximum === "number" && value >= rule.exclusiveMaximum) return false;
    } else if (typeof value === "string" && (rule.minLength !== undefined || rule.maxLength !== undefined)) {
      // JSON Schema counts Unicode code points, not UTF-16 code units.
      let length = 0;
      for (const _character of value) { spend(); length++; }
      if (typeof rule.minLength === "number" && length < rule.minLength) return false;
      if (typeof rule.maxLength === "number" && length > rule.maxLength) return false;
    } else if (Array.isArray(value)) {
      if (typeof rule.minItems === "number" && value.length < rule.minItems) return false;
      if (typeof rule.maxItems === "number" && value.length > rule.maxItems) return false;
      if (rule.items !== undefined && !value.every((item) => matches(rule.items!, item))) return false;
    } else if (isJsonObject(value)) {
      const keys = Object.keys(value);
      if (typeof rule.minProperties === "number" && keys.length < rule.minProperties) return false;
      if (typeof rule.maxProperties === "number" && keys.length > rule.maxProperties) return false;
      if (Array.isArray(rule.required) && rule.required.some((key) => !Object.hasOwn(value, key as string))) return false;
      const properties = rule.properties as JsonObject | undefined;
      for (const key of keys) {
        spend();
        if (properties && Object.hasOwn(properties, key)) {
          if (!matches(properties[key]!, value[key]!)) return false;
        } else if (rule.additionalProperties !== undefined && !matches(rule.additionalProperties, value[key]!)) {
          return false;
        }
      }
    }
    return true;
  };
  if (!matches(schema, input)) throw new NativeSchemaError("INVALID_INPUT");
  if (performance.now() >= deadline) throw new NativeSchemaError("VALIDATION_LIMIT");
  return input;
}
