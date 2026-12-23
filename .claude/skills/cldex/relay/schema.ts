import { isObject, type JsonObject } from "./json.ts";

function schemaMap(value: unknown, keyword: string): JsonObject {
  if (!isObject(value)) throw new Error(`${keyword} must be an object`);
  return value;
}

function schemaList(value: unknown, keyword: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${keyword} must be an array`);
  return value;
}

function nullable(schema: unknown): unknown {
  if (!isObject(schema)) return schema;
  if (Array.isArray(schema.enum) && !schema.enum.includes(null)) schema.enum.push(null);
  if (typeof schema.type === "string") {
    schema.type = [schema.type, "null"];
  } else if (Array.isArray(schema.type)) {
    if (!schema.type.includes("null")) schema.type.push("null");
  } else if (schema.anyOf !== undefined) {
    const alternatives = schemaList(schema.anyOf, "anyOf");
    if (!alternatives.some((part) => isObject(part) && part.type === "null")) {
      alternatives.push({ type: "null" });
    }
  } else {
    return { anyOf: [schema, { type: "null" }] };
  }
  return schema;
}

function walk(value: unknown): void {
  if (typeof value === "boolean") return;
  const schema = schemaMap(value, "Schema");
  const type = schema.type;
  if (
    type != null &&
    typeof type !== "string" &&
    !(Array.isArray(type) && type.every((item) => typeof item === "string"))
  ) {
    throw new Error("type must be a string or an array of strings");
  }
  const objectType = type === "object" || (Array.isArray(type) && type.includes("object"));
  const properties =
    schema.properties === undefined ? undefined : schemaMap(schema.properties, "properties");
  if (properties && (objectType || type == null)) {
    if (type == null) schema.type = "object";
    if (schema.additionalProperties === undefined) schema.additionalProperties = false;
    const required = schema.required == null ? [] : schemaList(schema.required, "required");
    if (required.some((key) => typeof key !== "string"))
      throw new Error("required must contain only strings");
    for (const key of Object.keys(properties)) {
      if (!required.includes(key)) properties[key] = nullable(properties[key]);
      walk(properties[key]);
    }
    schema.required = Object.keys(properties);
  } else if (objectType && schema.additionalProperties === undefined) {
    schema.additionalProperties = false;
  }
  if (schema.items !== undefined) walk(schema.items);
  for (const keyword of ["$defs", "definitions"]) {
    if (schema[keyword] !== undefined) {
      for (const child of Object.values(schemaMap(schema[keyword], keyword))) walk(child);
    }
  }
  for (const keyword of ["anyOf", "oneOf"]) {
    if (schema[keyword] !== undefined) {
      for (const child of schemaList(schema[keyword], keyword)) walk(child);
    }
  }
}

export function normalizeSchema(value: unknown): JsonObject | undefined {
  if (value == null) return undefined;
  const schema = schemaMap(value, "Output schema");
  walk(schema);
  if (schema.type !== "object") throw new Error('Output schema root must have type "object"');
  return schema;
}
