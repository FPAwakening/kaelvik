/**
 * A small JSON Schema (draft 2020-12) validator covering the keywords the
 * extension schemas use. The schemas themselves are the contract published
 * with the market, so a manifest is judged by exactly what is written there.
 */
export interface JsonSchema {
  $id?: string;
  $schema?: string;
  $ref?: string;
  $defs?: Record<string, JsonSchema>;
  title?: string;
  description?: string;
  type?: JsonType | JsonType[];
  enum?: readonly unknown[];
  const?: unknown;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchema;
  propertyNames?: JsonSchema;
  maxProperties?: number;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
}

export type JsonType = "string" | "number" | "integer" | "boolean" | "object" | "array" | "null";

function typeOf(value: unknown): JsonType {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value as JsonType;
}

function matchesType(value: unknown, type: JsonType): boolean {
  const actual = typeOf(value);
  return actual === type || (type === "number" && actual === "integer");
}

/** Every way `value` falls short of `schema`, as "path: what is wrong"; empty when it conforms. */
export function validate(schema: JsonSchema, value: unknown, root: JsonSchema = schema): string[] {
  const errors: string[] = [];
  walk(schema, value, "$", root, errors);
  return errors;
}

function resolve(ref: string, root: JsonSchema): JsonSchema {
  const name = /^#\/\$defs\/([A-Za-z0-9_-]+)$/.exec(ref)?.[1];
  const target = name === undefined ? undefined : root.$defs?.[name];
  if (target === undefined) throw new Error(`unknown schema reference ${ref}`);
  return target;
}

function walk(
  schema: JsonSchema,
  value: unknown,
  path: string,
  root: JsonSchema,
  errors: string[],
) {
  if (errors.length >= 50) return;
  if (schema.$ref !== undefined) {
    walk(resolve(schema.$ref, root), value, path, root, errors);
    return;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((type) => matchesType(value, type))) {
      errors.push(`${path}: must be ${types.join(" or ")}`);
      return;
    }
  }
  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${path}: must be ${JSON.stringify(schema.const)}`);
  }
  if (schema.enum !== undefined && !schema.enum.includes(value)) {
    errors.push(
      `${path}: must be one of ${schema.enum.map((item) => JSON.stringify(item)).join(", ")}`,
    );
  }
  if (typeof value === "string") {
    const length = [...value].length;
    if (schema.minLength !== undefined && length < schema.minLength) {
      errors.push(`${path}: must be at least ${schema.minLength} characters`);
    }
    if (schema.maxLength !== undefined && length > schema.maxLength) {
      errors.push(`${path}: must be at most ${schema.maxLength} characters`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value)) {
      errors.push(`${path}: does not match ${schema.pattern}`);
    }
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: must be at least ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: must be at most ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: needs at least ${schema.minItems} items`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      errors.push(`${path}: allows at most ${schema.maxItems} items`);
    }
    if (schema.uniqueItems === true) {
      const seen = new Set(value.map((item) => JSON.stringify(item)));
      if (seen.size !== value.length) errors.push(`${path}: items must be unique`);
    }
    if (schema.items !== undefined) {
      const items = schema.items;
      value.forEach((item, index) => {
        walk(items, item, `${path}[${index}]`, root, errors);
      });
    }
  }
  if (typeOf(value) === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) {
      errors.push(`${path}: allows at most ${schema.maxProperties} properties`);
    }
    for (const name of schema.required ?? []) {
      if (!Object.hasOwn(record, name)) errors.push(`${path}: missing required property "${name}"`);
    }
    for (const key of keys) {
      const child = `${path}.${key}`;
      if (schema.propertyNames !== undefined) {
        walk(schema.propertyNames, key, `${child} (name)`, root, errors);
      }
      const known =
        schema.properties !== undefined && Object.hasOwn(schema.properties, key)
          ? schema.properties[key]
          : undefined;
      if (known !== undefined) {
        walk(known, record[key], child, root, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: unknown property "${key}"`);
      } else if (typeof schema.additionalProperties === "object") {
        walk(schema.additionalProperties, record[key], child, root, errors);
      }
    }
  }
}
