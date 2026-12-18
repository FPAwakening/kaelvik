#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const schemaPath = join(root, "packages/protocol/schema/core-protocol.v1.json");
const tsPath = join(root, "packages/protocol/src/core.generated.ts");
const rustPath = join(root, "crates/core/src/protocol.rs");
const schema = JSON.parse(readFileSync(schemaPath, "utf8"));
const defs = schema.$defs;

if (defs === undefined || typeof defs !== "object" || defs === null || Array.isArray(defs)) {
  throw new Error("core protocol schema needs a $defs object");
}

function unsupported(kind, name, detail) {
  throw new Error(`${name}: unsupported schema for ${kind}: ${detail}`);
}

function refName(schema, name) {
  const prefix = "#/$defs/";
  if (typeof schema.$ref !== "string" || !schema.$ref.startsWith(prefix)) {
    unsupported("reference", name, JSON.stringify(schema));
  }
  const target = schema.$ref.slice(prefix.length);
  if (!Object.hasOwn(defs, target)) {
    unsupported("reference", name, `missing ${target}`);
  }
  return target;
}

function isAnyJson(schema) {
  return (
    typeof schema === "object" &&
    schema !== null &&
    !Array.isArray(schema) &&
    Object.keys(schema).every((key) => ["description", "title"].includes(key))
  );
}

function assertOnlyKeys(schema, allowed, kind, name) {
  const extras = Object.keys(schema).filter(
    (key) => !["description", "title", ...allowed].includes(key),
  );
  if (extras.length > 0) unsupported(kind, name, `unexpected ${extras.join(", ")}`);
}

function tsType(schema, name) {
  if (isAnyJson(schema)) return "unknown";
  if (schema.$ref !== undefined) {
    const target = refName(schema, name);
    return target === "JsonValue" ? "unknown" : target;
  }
  if (schema.type === "string" || schema.type === "boolean") {
    assertOnlyKeys(schema, ["type"], schema.type, name);
    return schema.type;
  }
  if (schema.type === "integer" || schema.type === "number") {
    assertOnlyKeys(schema, ["type"], schema.type, name);
    return "number";
  }
  if (schema.type === "array") {
    assertOnlyKeys(schema, ["type", "items"], "array", name);
    const item = tsType(schema.items ?? {}, `${name}[]`);
    return `${item.includes(" | ") ? `(${item})` : item}[]`;
  }
  unsupported("TypeScript type", name, JSON.stringify(schema));
}

function rustType(schema, name) {
  if (isAnyJson(schema)) return "serde_json::Value";
  if (schema.$ref !== undefined) {
    const target = refName(schema, name);
    return target === "JsonValue" ? "serde_json::Value" : target;
  }
  if (schema.type === "string") return "String";
  if (schema.type === "boolean") return "bool";
  if (schema.type === "integer") return "i64";
  if (schema.type === "number") return "f64";
  if (schema.type === "array") {
    return `Vec<${rustType(schema.items ?? {}, `${name}[]`)}>`;
  }
  unsupported("Rust type", name, JSON.stringify(schema));
}

function rustFieldName(name) {
  const snake = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[.-]/g, "_")
    .toLowerCase();
  return snake === "type" ? "type_" : snake;
}

function rustVariantName(value) {
  const parts = value.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (parts.length === 0) unsupported("enum variant", value, "empty");
  if (/^[0-9]/.test(value)) return `V${parts.join("_")}`;
  return parts.map((part) => part[0].toUpperCase() + part.slice(1)).join("");
}

function enumValues(schema, name) {
  if (
    schema.type !== "string" ||
    !Array.isArray(schema.enum) ||
    schema.enum.some((value) => typeof value !== "string")
  ) {
    unsupported("string enum", name, JSON.stringify(schema));
  }
  assertOnlyKeys(schema, ["type", "enum"], "string enum", name);
  if (new Set(schema.enum).size !== schema.enum.length) {
    unsupported("string enum", name, "duplicate values");
  }
  const variants = schema.enum.map(rustVariantName);
  if (new Set(variants).size !== variants.length) {
    unsupported("string enum", name, "values collapse to the same Rust variant");
  }
  return schema.enum;
}

function objectShape(schema, name) {
  if (
    schema.type !== "object" ||
    typeof schema.properties !== "object" ||
    schema.properties === null ||
    Array.isArray(schema.properties)
  ) {
    unsupported("object", name, JSON.stringify(schema));
  }
  assertOnlyKeys(schema, ["type", "required", "properties"], "object", name);
  if (
    schema.required !== undefined &&
    (!Array.isArray(schema.required) ||
      schema.required.some((field) => typeof field !== "string") ||
      new Set(schema.required).size !== schema.required.length)
  ) {
    unsupported("object", name, "required must be a list of distinct field names");
  }
  const required = schema.required ?? [];
  const properties = Object.entries(schema.properties);
  const missing = required.filter((field) => !Object.hasOwn(schema.properties, field));
  if (missing.length > 0)
    unsupported("object", name, `required fields missing: ${missing.join(", ")}`);
  return { required, properties };
}

function unionRefs(schema, name) {
  if (!Array.isArray(schema.oneOf) || schema.oneOf.length < 2) {
    unsupported("union", name, JSON.stringify(schema));
  }
  assertOnlyKeys(schema, ["oneOf"], "union", name);
  return schema.oneOf.map((item) => refName(item, name));
}

function sharedTypePrefix(names) {
  let prefix = names[0] ?? "";
  for (const name of names.slice(1)) {
    while (!name.startsWith(prefix)) prefix = prefix.slice(0, -1);
  }
  return names.every((name) => /^[A-Z0-9]/.test(name.slice(prefix.length))) ? prefix : "";
}

function pushTsUnion(lines, name, parts) {
  const inline = `export type ${name} = ${parts.join(" | ")};`;
  if (inline.length <= 100) {
    lines.push(inline);
    return;
  }
  lines.push(`export type ${name} =`);
  parts.forEach((part, index) => {
    lines.push(`  | ${part}${index === parts.length - 1 ? ";" : ""}`);
  });
}

function generateTs() {
  const lines = [
    "// Generated from packages/protocol/schema/core-protocol.v1.json by scripts/generate-core-protocol.mjs; do not edit.",
    "",
  ];
  for (const [name, def] of Object.entries(defs)) {
    if (name === "JsonValue") continue;
    if (def.type === "string" && def.enum !== undefined) {
      const values = enumValues(def, name);
      pushTsUnion(
        lines,
        name,
        values.map((value) => JSON.stringify(value)),
      );
    } else if (def.type === "object") {
      const shape = objectShape(def, name);
      lines.push(`export type ${name} = {`);
      for (const [field, fieldSchema] of shape.properties) {
        const optional = shape.required.includes(field) ? "" : "?";
        lines.push(`  ${field}${optional}: ${tsType(fieldSchema, `${name}.${field}`)};`);
      }
      lines.push("};");
    } else if (def.oneOf !== undefined) {
      const refs = unionRefs(def, name);
      pushTsUnion(lines, name, refs);
    } else {
      unsupported("definition", name, JSON.stringify(def));
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

function generateRust() {
  const lines = [
    "// Generated from packages/protocol/schema/core-protocol.v1.json by scripts/generate-core-protocol.mjs; do not edit.",
    "",
    "// The schema is the contract surface; server handlers adopt domain types incrementally.",
    "#![allow(dead_code)]",
    "",
    "use serde::{Deserialize, Serialize};",
    "",
  ];
  for (const [name, def] of Object.entries(defs)) {
    if (name === "JsonValue") continue;
    if (def.type === "string" && def.enum !== undefined) {
      const values = enumValues(def, name);
      lines.push("#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]");
      lines.push(`pub enum ${name} {`);
      for (const value of values) {
        lines.push(`    #[serde(rename = ${JSON.stringify(value)})]`);
        lines.push(`    ${rustVariantName(value)},`);
      }
      lines.push("}");
    } else if (def.type === "object") {
      const shape = objectShape(def, name);
      lines.push("#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]");
      lines.push(`pub struct ${name} {`);
      for (const [field, fieldSchema] of shape.properties) {
        const rustField = rustFieldName(field);
        const required = shape.required.includes(field);
        const attributes = [];
        if (rustField !== field) attributes.push(`rename = ${JSON.stringify(field)}`);
        if (!required) {
          attributes.push("default");
          attributes.push('skip_serializing_if = "Option::is_none"');
        }
        if (attributes.length > 0) {
          const inline = `    #[serde(${attributes.join(", ")})]`;
          if (inline.length <= 80) {
            lines.push(inline);
          } else {
            lines.push("    #[serde(");
            attributes.forEach((attribute, index) => {
              lines.push(`        ${attribute}${index === attributes.length - 1 ? "" : ","}`);
            });
            lines.push("    )]");
          }
        }
        const base = rustType(fieldSchema, `${name}.${field}`);
        lines.push(`    pub ${rustField}: ${required ? base : `Option<${base}>`},`);
      }
      lines.push("}");
    } else if (def.oneOf !== undefined) {
      const refs = unionRefs(def, name);
      lines.push("#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]");
      lines.push("#[serde(untagged)]");
      lines.push(`pub enum ${name} {`);
      const prefix = sharedTypePrefix(refs);
      for (const target of refs) {
        const variant = target.slice(prefix.length);
        lines.push(`    ${variant}(${target}),`);
      }
      lines.push("}");
    } else {
      unsupported("definition", name, JSON.stringify(def));
    }
    lines.push("");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

const outputs = [
  [tsPath, generateTs()],
  [rustPath, generateRust()],
];

if (process.argv.includes("--check")) {
  const stale = outputs.filter(([path, text]) => readFileSync(path, "utf8") !== text);
  if (stale.length > 0) {
    for (const [path] of stale) {
      console.error(
        `${relative(root, path)} is stale; run node scripts/generate-core-protocol.mjs`,
      );
    }
    process.exit(1);
  }
  console.log("core protocol generated files are up to date");
} else {
  for (const [path, text] of outputs) writeFileSync(path, text);
  console.log("generated core protocol types");
}
