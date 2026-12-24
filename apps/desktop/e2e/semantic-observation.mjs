import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";

const ID = /^[a-z][a-z0-9-]{1,40}(?:\.[a-z][a-z0-9-]{1,60}){1,2}$/;
const MAX_NODES = 50_000;
const MAX_BYTES = 1_048_576;
const MAX_DIFFERENCES = 40;
const normalizer = "canonical-json-v1";

export function canonical(value) {
  let nodes = 0;
  function visit(next, depth) {
    if (++nodes > MAX_NODES || depth > 40) throw new Error("Observation too complex");
    if (next === null || typeof next === "boolean") return next;
    if (typeof next === "string") {
      if (Buffer.byteLength(next) > MAX_BYTES) throw new Error("Observation too large");
      return next;
    }
    if (typeof next === "number" && Number.isFinite(next) && !Object.is(next, -0)) return next;
    if (Array.isArray(next)) {
      const keys = Object.keys(next);
      if (
        Object.getPrototypeOf(next) !== Array.prototype ||
        Reflect.ownKeys(next).length !== next.length + 1 ||
        keys.length !== next.length ||
        keys.some(
          (key, index) =>
            key !== String(index) ||
            !Object.hasOwn(Object.getOwnPropertyDescriptor(next, key), "value"),
        )
      )
        throw new Error("Sparse or non-JSON observation");
      return next.map((item) => visit(item, depth + 1));
    }
    if (
      next &&
      typeof next === "object" &&
      [Object.prototype, null].includes(Object.getPrototypeOf(next))
    ) {
      const keys = Reflect.ownKeys(next);
      if (
        keys.some(
          (key) =>
            typeof key !== "string" ||
            !Object.getOwnPropertyDescriptor(next, key)?.enumerable ||
            !Object.hasOwn(Object.getOwnPropertyDescriptor(next, key), "value"),
        )
      )
        throw new Error("Observation must be explicit JSON data");
      return Object.fromEntries(keys.sort().map((key) => [key, visit(next[key], depth + 1)]));
    }
    throw new Error("Observation must be explicit JSON data");
  }
  const encoded = JSON.stringify(visit(value, 0));
  if (Buffer.byteLength(encoded) > MAX_BYTES) throw new Error("Observation too large");
  return encoded;
}

export function fingerprint(value) {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

function descriptor(value) {
  if (value === undefined) return { type: "missing", sha256: null };
  const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  // Even unexpected string values and object keys must not be copied from a tool trace into the report.
  return { type, sha256: fingerprint(value) };
}

function safeKey(key) {
  return /^[a-zA-Z][a-zA-Z0-9_-]{0,60}$/.test(key) ? key : `key-${fingerprint(key).slice(0, 12)}`;
}

function differences(expected, actual) {
  const result = [];
  function add(path, reference, observed) {
    if (result.length < MAX_DIFFERENCES) {
      result.push({ path, expected: descriptor(reference), actual: descriptor(observed) });
    }
  }
  function visit(path, reference, observed) {
    if (result.length >= MAX_DIFFERENCES) return;
    if (Object.is(reference, observed)) return;
    if (
      reference !== null &&
      observed !== null &&
      typeof reference === "object" &&
      typeof observed === "object"
    ) {
      if (Array.isArray(reference) && Array.isArray(observed)) {
        if (reference.length !== observed.length)
          add(`${path}/length`, reference.length, observed.length);
        for (let i = 0; i < Math.min(reference.length, observed.length); i++) {
          visit(`${path}/${i}`, reference[i], observed[i]);
        }
        return;
      }
      if (!Array.isArray(reference) && !Array.isArray(observed)) {
        for (const key of Object.keys(reference)) {
          visit(
            `${path}/${safeKey(key)}`,
            reference[key],
            Object.hasOwn(observed, key) ? observed[key] : undefined,
          );
        }
        for (const key of Object.keys(observed)) {
          if (!Object.hasOwn(reference, key))
            add(`${path}/extra-${fingerprint(key).slice(0, 12)}`, undefined, observed[key]);
        }
        return;
      }
    }
    add(path, reference, observed);
  }
  visit("$", expected, actual);
  return result;
}

export function prove({ id, input, expected, actual }) {
  if (typeof id !== "string" || !ID.test(id)) throw new Error("Invalid observation id");
  // Object key order is insignificant; array order, whitespace, case, numbers,
  // null/missing distinctions and every explicitly selected field remain exact.
  const expectedJson = canonical(expected);
  const actualJson = canonical(actual);
  const reference = JSON.parse(expectedJson);
  const observed = JSON.parse(actualJson);
  const expectedHash = fingerprint(reference);
  const actualHash = fingerprint(observed);
  const equal = expectedJson === actualJson;
  const diff = equal ? [] : differences(reference, observed);
  const record = {
    id,
    normalizer,
    inputHash: fingerprint(input),
    expectedHash,
    actualHash,
    equal,
    differences: diff,
  };
  const file = process.env.KAELVIK_CONFORMANCE_OBSERVATIONS;
  if (file) appendFileSync(file, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
  assert.ok(
    equal,
    `Semantic conformance ${id} failed at ${diff.map((entry) => entry.path).join(", ")}`,
  );
  return record;
}
