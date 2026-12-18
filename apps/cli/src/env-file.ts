import { readFileSync } from "node:fs";

/**
 * Which `.env` entries the CLI may take from the project it is pointed at.
 * The file is repository content — it is as writable by the agent as anything
 * else in the project — so it configures the model and nothing else. Anything
 * that chooses a binary, a home, a server, a policy key or the network rules
 * would let a cloned repository replace the trusted base it runs under.
 */
const ALLOWED = /^KAELVIK_(MODEL|EMBEDDING)_[A-Z0-9_]+$/;

/**
 * Reads a `.env` file without touching `process.env`: the shell's variables
 * are the user's, the file's are the repository's, and the two must never
 * merge into one trusted environment. Returns only the whitelisted entries.
 */
export function readEnvFile(path: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const body = line.startsWith("export ") ? line.slice(7).trimStart() : line;
    const at = body.indexOf("=");
    if (at < 1) continue;
    const key = body.slice(0, at).trim();
    let value = body.slice(at + 1).trim();
    // Paired quotes strip; inside double quotes the usual escapes apply.
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    } else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    } else {
      // An unquoted value ends at a comment that follows whitespace.
      const comment = value.search(/\s#/);
      if (comment >= 0) value = value.slice(0, comment).trimEnd();
    }
    if (ALLOWED.test(key) && !(key in out)) out[key] = value;
  }
  return out;
}

/** The variable as the shell set it, falling back to the project's file. */
export function envOr(file: Record<string, string>, key: string): string | undefined {
  const own = process.env[key];
  return own !== undefined && own !== "" ? own : file[key];
}
