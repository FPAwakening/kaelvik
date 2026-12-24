const INPUT_BYTES = 64 * 1024;
const MAX_DEPTH = 20;
const MAX_NODES = 8192;

/** JSON.parse accepts duplicate names. A reviewed response must have only one interpretation. */
export function parseHoronJson(raw: unknown, integersOnly = false): unknown {
  if (
    typeof raw !== "string" ||
    raw.length > INPUT_BYTES ||
    Buffer.byteLength(raw, "utf8") > INPUT_BYTES
  )
    return undefined;
  let at = 0;
  let nodes = 0;
  const fail = () => {
    throw Error("Invalid JSON response");
  };
  const space = () => {
    while (at < raw.length && " \r\n\t".includes(raw[at] ?? "")) at++;
  };
  const string = (): string => {
    const start = at++;
    while (at < raw.length) {
      const ch = raw[at++];
      if (ch === "\\") {
        at++;
        continue;
      }
      if (ch === '"') {
        const value: unknown = JSON.parse(raw.slice(start, at));
        if (typeof value !== "string") throw Error("Invalid string");
        // Lone UTF-16 surrogates cannot be represented in upstream UTF-8 canonical JSON.
        for (let i = 0; i < value.length; i++) {
          const c = value.charCodeAt(i);
          if (c >= 0xd800 && c <= 0xdbff) {
            const next = value.charCodeAt(++i);
            if (!(next >= 0xdc00 && next <= 0xdfff)) fail();
          } else if (c >= 0xdc00 && c <= 0xdfff) fail();
        }
        return value;
      }
    }
    throw Error("Unterminated string");
  };
  const value = (depth: number): void => {
    if (depth > MAX_DEPTH || ++nodes > MAX_NODES) fail();
    space();
    switch (raw[at]) {
      case "{": {
        at++;
        space();
        const keys = new Set<string>();
        if (raw[at] === "}") {
          at++;
          return;
        }
        while (at < raw.length) {
          if (raw[at] !== '"') fail();
          const key = string();
          if (keys.has(key)) fail();
          keys.add(key);
          space();
          if (raw[at++] !== ":") fail();
          value(depth + 1);
          space();
          if (raw[at] === "}") {
            at++;
            return;
          }
          if (raw[at++] !== ",") fail();
          space();
        }
        fail();
        return;
      }
      case "[": {
        at++;
        space();
        if (raw[at] === "]") {
          at++;
          return;
        }
        while (at < raw.length) {
          value(depth + 1);
          space();
          if (raw[at] === "]") {
            at++;
            return;
          }
          if (raw[at++] !== ",") fail();
          space();
        }
        fail();
        return;
      }
      case '"':
        string();
        return;
      default: {
        const start = at;
        while (at < raw.length && !",]} \r\n\t".includes(raw[at] ?? "")) at++;
        const token = raw.slice(start, at);
        const parsed: unknown = JSON.parse(token);
        if (
          typeof parsed === "number" &&
          (!Number.isFinite(parsed) ||
            (integersOnly && (!Number.isSafeInteger(parsed) || /[.eE]/.test(token))))
        )
          fail();
        if (parsed !== null && typeof parsed !== "number" && typeof parsed !== "boolean") fail();
      }
    }
  };
  try {
    value(0);
    space();
    if (at !== raw.length) return undefined;
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function exactHoronFields(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

export function horonText(
  value: unknown,
  maxBytes = 16 * 1024,
  allowEmpty = false,
): value is string {
  if (
    typeof value !== "string" ||
    (!allowEmpty && !value.trim()) ||
    Buffer.byteLength(value, "utf8") > maxBytes
  )
    return false;
  for (let i = 0; i < value.length; i++) {
    const n = value.charCodeAt(i);
    if (
      (n < 32 && n !== 9 && n !== 10 && n !== 13) ||
      n === 127 ||
      (n >= 0x202a && n <= 0x202e) ||
      (n >= 0x2066 && n <= 0x2069)
    )
      return false;
  }
  return true;
}
