/**
 * Redaction for conversation content that leaves the person who had it
 * (ADR 0062): a read-only share link and a handoff file. Two things are
 * withheld by default — credential-shaped strings anywhere in the text, and
 * what the agent read from or wrote to a protected path — because whoever
 * receives the copy was never shown them by the core.
 *
 * The credential shapes mirror `crates/core/src/secrets.rs` (the scan before
 * a submission) and the protected names mirror `policy::is_protected`; keep
 * the three in step.
 */

/** What replaces a credential-shaped string. */
export const REDACTED = "[已隐去：疑似密钥]";
/** What replaces the content of a call on a protected path. */
export const WITHHELD = "[已隐去：受保护路径的内容]";

const TOKEN = /[A-Za-z0-9_-]/;

/**
 * The built-in masking rules, each with a stable id the settings page and the
 * organization policy can switch off individually. `tier` scopes them: a
 * "secrets" rule also runs under "full".
 */
export const BUILTIN_RULES: readonly { id: string; tier: "secrets" | "full" }[] = [
  { id: "token:aws", tier: "secrets" },
  { id: "token:github", tier: "secrets" },
  { id: "token:gitlab", tier: "secrets" },
  { id: "token:gitea", tier: "secrets" },
  { id: "token:slack", tier: "secrets" },
  { id: "token:generic", tier: "secrets" },
  { id: "token:google", tier: "secrets" },
  { id: "named-secret", tier: "secrets" },
  { id: "pem-key", tier: "secrets" },
  { id: "org-domain", tier: "secrets" },
  { id: "personal:id", tier: "full" },
  { id: "personal:phone", tier: "full" },
  { id: "personal:email", tier: "full" },
  { id: "net:private-ip", tier: "full" },
];

/** Each: the rule it answers to, the prefix, how many characters must follow, and which count. */
const SHAPES: [string, string, number, RegExp][] = [
  ["token:aws", "AKIA", 16, /[A-Z0-9]/],
  ["token:github", "ghp_", 36, /[A-Za-z0-9]/],
  ["token:github", "gho_", 36, /[A-Za-z0-9]/],
  ["token:github", "ghs_", 36, /[A-Za-z0-9]/],
  ["token:github", "github_pat_", 40, /[A-Za-z0-9_]/],
  ["token:gitlab", "glpat-", 20, /[A-Za-z0-9_-]/],
  ["token:gitea", "gitea_pat_", 40, /[0-9a-fA-F]/],
  ["token:slack", "xoxb-", 20, /[A-Za-z0-9-]/],
  ["token:generic", "sk-", 32, /[A-Za-z0-9_-]/],
  ["token:google", "AIza", 35, /[A-Za-z0-9_-]/],
];

const SECRET_NAMES = [
  "password",
  "passwd",
  "secret",
  "api_key",
  "apikey",
  "api-key",
  "access_token",
];
const PLACEHOLDER_WORDS = [
  "example",
  "changeme",
  "placeholder",
  "your_",
  "your-",
  "xxxx",
  "****",
  "dummy",
  "test",
];

function isPlaceholder(value: string): boolean {
  const lower = value.toLowerCase();
  return (
    value.includes("${") ||
    value.includes("{{") ||
    value.includes("<") ||
    value.startsWith("$") ||
    value.includes("process.env") ||
    value.includes("os.environ") ||
    PLACEHOLDER_WORDS.some((word) => lower.includes(word)) ||
    /^[a-z _]*$/.test(value)
  );
}

/** The class of thing a rule caught; "custom" marks a rule the person or the organization wrote. */
export type MaskKind = "secret" | "personal" | "address" | "custom";

/** What one masked span is replaced by — the fixed label, or a placeholder the host can put back. */
export type MaskSubstitute = (original: string, kind: MaskKind, rule: string) => string;

/** One span a masking pass hid: what class of thing it is, which rule caught it, and the text itself. */
export interface MaskedSpan {
  kind: MaskKind;
  /** A builtin rule id, or the name of a custom rule. */
  rule: string;
  /** The text that was hidden — the person's own copy, kept for the notice and the restore map. */
  original: string;
}

/** A rule the person or the organization writes on top of the built-ins. */
export interface CustomRule {
  /** Shown in notices and the rules editor. */
  name: string;
  /** A JavaScript regex source; a pattern that does not compile is skipped. */
  pattern: string;
  /** Which capture group to mask; absent or 0 masks the whole match. */
  group?: number;
  /** Match without regard to case. */
  insensitive?: boolean;
}

/** The rule switches a conversation's masking applies. */
export interface DlpRules {
  /** Built-in rule ids switched off. */
  disabled?: readonly string[];
  /** Extra patterns on top of the built-ins. */
  custom?: readonly CustomRule[];
  /**
   * The internal hostnames the `org-domain` rule masks (`name` or `*.name`,
   * optionally with a port). Declared on purpose — a network allowlist is a
   * permission list, not a list of internal addresses.
   */
  domains?: readonly string[];
}

/** Whether a rule is on for this pass. */
type RuleGate = (rule: string) => boolean;

/** Replaces known token shapes, keeping the text around them. */
function maskShapes(
  text: string,
  sub: MaskSubstitute,
  on: RuleGate,
): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const [rule, prefix, needed, counts] of SHAPES) {
    if (!on(rule)) continue;
    let from = 0;
    for (;;) {
      const start = out.indexOf(prefix, from);
      if (start < 0) break;
      // Not the tail of a longer word, e.g. "task-" does not start an "sk-" key.
      const fresh = start === 0 || !TOKEN.test(out[start - 1] ?? "");
      let end = start + prefix.length;
      while (end < out.length && counts.test(out[end] ?? "")) end += 1;
      if (fresh && end - start - prefix.length >= needed) {
        const mask = sub(out.slice(start, end), "secret", rule);
        out = `${out.slice(0, start)}${mask}${out.slice(end)}`;
        count += 1;
        from = start + mask.length;
      } else {
        from = start + prefix.length;
      }
    }
  }
  return { text: out, count };
}

/** `password = "longvalue"` and its relatives: the quoted literal is replaced. */
function maskAssigned(
  text: string,
  sub: MaskSubstitute,
  on: RuleGate,
): { text: string; count: number } {
  let count = 0;
  if (!on("named-secret")) return { text, count };
  const lines = text.split("\n").map((line) => {
    const lower = line.toLowerCase();
    let out = line;
    for (const name of SECRET_NAMES) {
      let from = 0;
      for (;;) {
        const at = lower.indexOf(name, from);
        if (at < 0) break;
        from = at + name.length;
        const match = /^[A-Za-z0-9_"']*\s*[=:][=\s>]*(["'`])/.exec(line.slice(from));
        if (match === null) continue;
        const quote = match[1] ?? '"';
        const open = from + match[0].length;
        const close = line.indexOf(quote, open);
        const literal = line.slice(open, close < 0 ? undefined : close);
        if (literal.length >= 12 && !isPlaceholder(literal) && out.includes(literal)) {
          out = out.split(literal).join(sub(literal, "secret", "named-secret"));
          count += 1;
        }
      }
    }
    return out;
  });
  return { text: lines.join("\n"), count };
}

const PRIVATE_KEY =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g;

/** Masks every credential-shaped string in `text`; `count` says how many. */
export function redactSecrets(
  text: string,
  sub: MaskSubstitute = () => REDACTED,
  on: RuleGate = () => true,
): { text: string; count: number } {
  let count = 0;
  let out = on("pem-key")
    ? text.replace(PRIVATE_KEY, (original) => {
        count += 1;
        return sub(original, "secret", "pem-key");
      })
    : text;
  const shaped = maskShapes(out, sub, on);
  out = shaped.text;
  count += shaped.count;
  const assigned = maskAssigned(out, sub, on);
  return { text: assigned.text, count: count + assigned.count };
}

/** What replaces a personal identifier. */
export const REDACTED_PERSONAL = "[已隐去：个人信息]";
/** What replaces an internal hostname or address. */
export const REDACTED_ADDRESS = "[已隐去：内部地址]";
/** What replaces a span a custom rule caught. */
export const REDACTED_CUSTOM = "[已隐去：自定义规则]";

/**
 * Personal identifiers the agent may pick up from files or the person (FR-SE-02):
 * mainland ID numbers, mobile numbers and e-mail addresses. Kept deliberately
 * narrow — shapes that appear in everyday data, not everything that could be
 * private.
 */
const PERSONAL: [string, RegExp][] = [
  ["personal:id", /\b\d{17}[\dXx]\b/g],
  ["personal:phone", /\b1[3-9]\d{9}\b/g],
  // The domain starts with a letter: `name@version`, `icon@2x.png` and `vue@3.js`
  // are package specs and file names, not addresses.
  ["personal:email", /\b[A-Za-z0-9._%+-]+@[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z0-9-]+)+\b/g],
];

/** Private network addresses: internal topology, not something a model needs. */
const PRIVATE_ADDRESS =
  /\b10\.(?:\d{1,3}\.){2}\d{1,3}\b|\b172\.(?:1[6-9]|2\d|3[01])\.(?:\d{1,3}\.)\d{1,3}\b|\b192\.168\.(?:\d{1,3}\.)\d{1,3}\b/g;

/** The host part of one network destination (`name` or `*.name`, with or without a port). */
export function hostOf(destination: string): { host: string; wildcard: boolean } | undefined {
  const name = destination.replace(/:\d{1,5}$/, "");
  const wildcard = name.startsWith("*.");
  const host = wildcard ? name.slice(2) : name;
  return host === "" ? undefined : { host: host.toLowerCase(), wildcard };
}

function maskDomains(
  text: string,
  domains: readonly string[],
  sub: MaskSubstitute,
): { text: string; count: number } {
  const patterns = domains.flatMap((entry) => {
    const found = hostOf(entry);
    if (found === undefined) return [];
    const escaped = found.host.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    // A destination without a wildcard covers exactly that name; a `*.` one
    // covers it and everything below it. The boundary keeps `corp.internal`
    // out of `evilcorp.internal`.
    return [new RegExp(`(?<![a-z0-9-])(?:[a-z0-9-]+\\.)*${escaped}(?![a-z0-9-])`, "gi")];
  });
  let count = 0;
  let out = text;
  for (const pattern of patterns) {
    out = out.replace(pattern, (original) => {
      count += 1;
      return sub(original, "address", "org-domain");
    });
  }
  return { text: out, count };
}

/** The most custom rules one pass applies — a cap on what a bad configuration can cost. */
const MAX_CUSTOM = 32;

/**
 * Runs person- or organization-written patterns. Each masks either its whole
 * match or the capture group `group` names. A pattern that fails to compile is
 * skipped — the rules editor's preview shows the error before it is saved.
 */
function maskCustom(
  text: string,
  rules: readonly CustomRule[],
  sub: MaskSubstitute,
): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const rule of rules.slice(0, MAX_CUSTOM)) {
    if (typeof rule.pattern !== "string" || rule.pattern === "") continue;
    let re: RegExp;
    try {
      re = new RegExp(rule.pattern, `g${rule.insensitive === true ? "i" : ""}`);
    } catch {
      continue;
    }
    const group = Number.isInteger(rule.group) && (rule.group ?? 0) >= 1 ? (rule.group ?? 0) : 0;
    const name = typeof rule.name === "string" && rule.name !== "" ? rule.name : "custom";
    let rebuilt = "";
    let cursor = 0;
    for (;;) {
      const match = re.exec(out);
      if (match === null) break;
      const captured = group >= 1 ? match[group] : undefined;
      const start = captured === undefined ? match.index : match.index + match[0].indexOf(captured);
      const span = captured ?? match[0];
      if (span === "") {
        // A zero-width match never advances on its own.
        if (re.lastIndex === match.index) re.lastIndex += 1;
        continue;
      }
      rebuilt += out.slice(cursor, start) + sub(span, "custom", name);
      cursor = start + span.length;
      count += 1;
      if (match[0] === "") re.lastIndex += 1;
    }
    out = rebuilt + out.slice(cursor);
  }
  return { text: out, count };
}

/** Which tiers of masking apply: "secrets" keeps only the high-confidence rules; "off" masks nothing. */
export type RedactScope = "off" | "secrets" | "full";

/** How one `redactOutbound` pass behaves beyond the text and domains. */
export interface RedactOptions {
  /** Which tiers apply; absent is "full". */
  scope?: RedactScope;
  /** Built-in rules switched off and extra patterns layered on. */
  rules?: DlpRules;
  /** What a masked span is replaced by; absent is the fixed labels. */
  sub?: MaskSubstitute;
}

/**
 * Everything that must not ride inside a model request (FR-SE-02): credential
 * shapes, personal identifiers, private addresses, and the organization's own
 * network destinations — the entries on its command allowlist are the names
 * its infrastructure goes by. Masking keeps the request answerable; blocking
 * would stop the work instead of the leak. The "secrets" scope masks only the
 * credential shapes, the assigned-secret names and the organization's domains —
 * the patterns that guess at ordinary text stay off. `rules.disabled` switches
 * built-in rules off individually, `rules.custom` layers patterns on top, and
 * "off" skips the pass entirely. `spans` lists everything that was hidden, for
 * the notice the person is shown.
 */
export function redactOutbound(
  text: string,
  internalDomains: readonly string[] = [],
  options: RedactOptions = {},
): { text: string; count: number; spans: MaskedSpan[] } {
  const scope = options.scope ?? "full";
  if (scope === "off") return { text, count: 0, spans: [] };
  const disabled = new Set(options.rules?.disabled ?? []);
  const on = (rule: string) => !disabled.has(rule);
  const spans: MaskedSpan[] = [];
  const substitute =
    options.sub ??
    ((_original: string, kind: MaskKind) =>
      kind === "secret"
        ? REDACTED
        : kind === "personal"
          ? REDACTED_PERSONAL
          : kind === "address"
            ? REDACTED_ADDRESS
            : REDACTED_CUSTOM);
  const sub: MaskSubstitute = (original, kind, rule) => {
    spans.push({ kind, rule, original });
    return substitute(original, kind, rule);
  };
  let count = 0;
  const secrets = redactSecrets(text, sub, on);
  let out = secrets.text;
  count += secrets.count;
  if (scope === "full") {
    for (const [rule, pattern] of PERSONAL) {
      if (!on(rule)) continue;
      out = out.replace(pattern, (original) => {
        count += 1;
        return sub(original, "personal", rule);
      });
    }
    if (on("net:private-ip")) {
      out = out.replace(PRIVATE_ADDRESS, (original) => {
        count += 1;
        return sub(original, "address", "net:private-ip");
      });
    }
  }
  if (on("org-domain")) {
    const domains = maskDomains(out, internalDomains, sub);
    out = domains.text;
    count += domains.count;
  }
  const custom = maskCustom(out, options.rules?.custom ?? [], sub);
  return { text: custom.text, count: count + custom.count, spans };
}

/** How one conversation's outbound masking behaves. */
export interface RedactMode {
  /** Which tiers apply; absent is "full". "off" masks nothing at all. */
  scope?: RedactScope;
  /**
   * Masked spans carry a stable placeholder the host puts back where the
   * model is asked to quote text verbatim — file-tool arguments — so anchors
   * still match the real file. Absent means the fixed labels: irreversible.
   */
  restore?: boolean;
  /** Built-in rules switched off and extra patterns layered on. */
  rules?: DlpRules;
  /** Internal hostnames the `org-domain` rule masks; the caller's resolved list. */
  domains?: readonly string[];
}

/**
 * The `dlp` field as a signed policy carries it: the person's own shape plus
 * `rules.combine`, which says how much room the person's own rules keep —
 * "only" replaces them (the person edits nothing), "merge" unions the two
 * sides' masking, and "off" sets the organization's rules aside so only the
 * person's apply.
 */
export interface PolicyDlp {
  scope: RedactScope;
  restore: boolean;
  rules?: DlpRules & { combine?: "only" | "merge" | "off" };
}

/**
 * A coarse screen against catastrophic backtracking: a quantified group whose
 * body itself carries a quantifier — the shape of `(a+)+` — is refused. This
 * is a heuristic, not a proof; the length and count caps bound the rest.
 * These patterns run against whole conversations on the desktop and against
 * shared replays on the server.
 */
function backtracks(pattern: string): boolean {
  // A quantified group whose body carries a quantifier of its own is the
  // classic catastrophic shape; quantified marks each open group that has one.
  const inner: boolean[] = [];
  let escaped = false;
  let inClass = false;
  const quantifierAhead = (at: number) => {
    const next = pattern[at];
    return next === "+" || next === "*" || next === "{" || next === "?";
  };
  for (let at = 0; at < pattern.length; at += 1) {
    const char = pattern[at] as string;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (inClass) {
      if (char === "]") inClass = false;
      continue;
    }
    if (char === "[") {
      inClass = true;
      continue;
    }
    if (char === "(") {
      inner.push(false);
      continue;
    }
    if (
      char === "+" ||
      char === "*" ||
      // "?" right after "(" names the group's kind — (?:, (?= — it quantifies nothing.
      (char === "?" && pattern[at - 1] !== "(") ||
      (char === "{" && /\d/.test(pattern[at + 1] ?? ""))
    ) {
      if (inner.length > 0) inner[inner.length - 1] = true;
      continue;
    }
    if (char === ")") {
      const had = inner.pop() === true;
      if (had && quantifierAhead(at + 1)) return true;
    }
  }
  return false;
}

/** One internal-host entry: `name` or `*.name`, an optional port. */
const DLP_DOMAIN = /^(\*\.)?[a-z0-9][a-z0-9.-]*(:[0-9]{1,5})?$/;

/** Returns the rule if `value` is a well-formed `dlp` field, or a sentence saying what is wrong. */
export function parsePolicyDlp(value: unknown): PolicyDlp | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "dlp must be an object";
  }
  const given = value as Record<string, unknown>;
  for (const key of Object.keys(given)) {
    if (key !== "scope" && key !== "restore" && key !== "rules") {
      return `"${key}" is not a dlp field`;
    }
  }
  if (given.scope !== "off" && given.scope !== "secrets" && given.scope !== "full") {
    return 'dlp scope must be "off", "secrets" or "full"';
  }
  if (given.restore !== undefined && typeof given.restore !== "boolean") {
    return "dlp restore must be a boolean";
  }
  const out: PolicyDlp = { scope: given.scope, restore: given.restore === true };
  if (given.rules === undefined || given.rules === null) return out;
  if (typeof given.rules !== "object" || Array.isArray(given.rules)) {
    return "dlp rules must be an object";
  }
  const held = given.rules as Record<string, unknown>;
  for (const key of Object.keys(held)) {
    if (!["combine", "disabled", "custom", "domains"].includes(key)) {
      return `"${key}" is not a dlp rules field`;
    }
  }
  const rules: NonNullable<PolicyDlp["rules"]> = {};
  if (held.combine !== undefined) {
    if (held.combine !== "only" && held.combine !== "merge" && held.combine !== "off") {
      return 'dlp rules combine must be "only", "merge" or "off"';
    }
    rules.combine = held.combine;
  }
  if (held.disabled !== undefined) {
    const known = new Set(BUILTIN_RULES.map((rule) => rule.id));
    if (
      !Array.isArray(held.disabled) ||
      !held.disabled.every((id) => typeof id === "string" && known.has(id))
    ) {
      return "dlp rules disabled must list built-in rule ids";
    }
    rules.disabled = [...new Set(held.disabled as string[])];
  }
  if (held.domains !== undefined) {
    if (!Array.isArray(held.domains) || held.domains.length > 128) {
      return "dlp rules domains must be a list of at most 128 hosts";
    }
    const domains: string[] = [];
    for (const entry of held.domains) {
      const host = typeof entry === "string" ? entry.trim().toLowerCase() : "";
      if (host === "" || host.length > 200 || !DLP_DOMAIN.test(host)) {
        return `dlp rules domains: ${JSON.stringify(entry)} is not a host name`;
      }
      if (!domains.includes(host)) domains.push(host);
    }
    rules.domains = domains;
  }
  if (held.custom !== undefined) {
    if (!Array.isArray(held.custom) || held.custom.length > 64) {
      return "dlp rules custom must be a list of at most 64 rules";
    }
    const custom: CustomRule[] = [];
    for (const entry of held.custom) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        return "each dlp custom rule must be an object";
      }
      const rule = entry as Record<string, unknown>;
      const name = typeof rule.name === "string" ? rule.name.trim() : "";
      if (name === "" || name.length > 40) {
        return "each dlp custom rule needs a name of at most 40 characters";
      }
      if (typeof rule.pattern !== "string" || rule.pattern === "" || rule.pattern.length > 500) {
        return `dlp custom rule ${JSON.stringify(name)} needs a pattern of at most 500 characters`;
      }
      try {
        new RegExp(rule.pattern);
      } catch {
        return `dlp custom rule ${JSON.stringify(name)} has a pattern that does not compile`;
      }
      if (backtracks(rule.pattern)) {
        return `dlp custom rule ${JSON.stringify(name)} nests quantifiers in a way that can take exponential time`;
      }
      if (
        rule.group !== undefined &&
        !(
          Number.isInteger(rule.group) &&
          (rule.group as number) >= 0 &&
          (rule.group as number) < 100
        )
      ) {
        return `dlp custom rule ${JSON.stringify(name)} has a group that is not a small whole number`;
      }
      if (rule.insensitive !== undefined && typeof rule.insensitive !== "boolean") {
        return `dlp custom rule ${JSON.stringify(name)} has an insensitive flag that is not a boolean`;
      }
      custom.push({
        name,
        pattern: rule.pattern,
        ...(typeof rule.group === "number" && rule.group > 0 ? { group: rule.group } : {}),
        ...(rule.insensitive === true ? { insensitive: true } : {}),
      });
    }
    rules.custom = custom;
  }
  return Object.keys(rules).length === 0 ? out : { ...out, rules };
}

const MASK_KIND_LABEL: Record<MaskKind, string> = {
  secret: "疑似密钥",
  personal: "个人信息",
  address: "内部地址",
  custom: "自定义规则",
};

/**
 * A conversation's masking state. Each span it masks for a model request is
 * remembered, so when the model quotes the placeholder back — a file_edit
 * anchor is the point — the host restores the original before the security
 * core sees the call. The same original always mints the same placeholder, so
 * the conversation stays self-consistent across requests.
 */
export class Redactor {
  readonly #scope: RedactScope;
  readonly #reversible: boolean;
  readonly #rules: DlpRules | undefined;
  /** A per-instance salt so a placeholder only ever means something to the map that minted it. */
  readonly #nonce = Math.random().toString(36).slice(2, 8);
  #next = 0;
  readonly #tokenOf = new Map<string, string>();
  readonly #originalOf = new Map<string, string>();

  constructor(mode: RedactMode = {}) {
    this.#scope = mode.scope ?? "full";
    this.#reversible = mode.restore === true;
    this.#rules = mode.rules;
  }

  /** How masking is applied. */
  get mode(): RedactMode {
    return {
      scope: this.#scope,
      restore: this.#reversible,
      ...(this.#rules === undefined ? {} : { rules: this.#rules }),
    };
  }

  /** Masks `text` like {@link redactOutbound}; with `restore` on, spans become stable placeholders. */
  mask(
    text: string,
    internalDomains: readonly string[] = [],
  ): { text: string; count: number; spans: MaskedSpan[] } {
    return redactOutbound(text, internalDomains, {
      scope: this.#scope,
      ...(this.#rules === undefined ? {} : { rules: this.#rules }),
      sub: (original, kind) => this.#placeholder(original, kind),
    });
  }

  /**
   * Puts every placeholder this instance minted back to its original. Unknown
   * placeholders — from another conversation, or written literally — pass
   * through untouched.
   */
  restore(text: string): string {
    if (this.#originalOf.size === 0) return text;
    let out = text;
    for (const [token, original] of this.#originalOf) {
      if (out.includes(token)) out = out.split(token).join(original);
    }
    return out;
  }

  #placeholder(original: string, kind: MaskKind): string {
    if (!this.#reversible) {
      return kind === "secret"
        ? REDACTED
        : kind === "personal"
          ? REDACTED_PERSONAL
          : REDACTED_ADDRESS;
    }
    const known = this.#tokenOf.get(original);
    if (known !== undefined) return known;
    const token = `[已隐去：${MASK_KIND_LABEL[kind]}·${this.#nonce}·${++this.#next}]`;
    this.#tokenOf.set(original, token);
    this.#originalOf.set(token, original);
    return token;
  }
}

/** The names the core itself never shows the agent (`policy::is_protected`). */
export function isProtectedPath(path: string): boolean {
  return path
    .replace(/\\/g, "/")
    .split("/")
    .some((component) => {
      const name = component.toLowerCase();
      const dot = name.lastIndexOf(".");
      const extension = dot >= 0 ? name.slice(dot + 1) : undefined;
      return (
        name === ".git" ||
        name === ".ssh" ||
        name === ".env" ||
        (name.startsWith(".env.") && name !== ".env.example") ||
        [".npmrc", ".netrc", ".pypirc", "credentials", "id_rsa", "id_ed25519"].includes(name) ||
        (extension !== undefined && ["pem", "key", "pfx", "p12"].includes(extension))
      );
    });
}

/**
 * Whether `path` falls under one of the organization's protected path
 * patterns (`ProtectedPath.pattern`): a pattern ending in `/` covers the
 * directory, `*` matches within one segment, `**` across segments.
 */
export function coveredBy(path: string, patterns: readonly string[]): boolean {
  const normal = path.replace(/\\/g, "/").replace(/^\.\//, "");
  return patterns.some((raw) => {
    const pattern = raw.replace(/\\/g, "/").replace(/^\.\//, "");
    if (pattern === "") return false;
    if (pattern.endsWith("/")) {
      return normal.startsWith(pattern) || normal.includes(`/${pattern}`);
    }
    const source = pattern
      .split("**")
      .map((piece) =>
        piece
          .split("*")
          .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
          .join("[^/]*"),
      )
      .join(".*");
    return new RegExp(`(^|/)${source}$`).test(normal);
  });
}

/** Path-looking arguments of a tool call: what the redactor checks against the protected list. */
export function pathsIn(argumentsText: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsText);
  } catch {
    return [];
  }
  const found: string[] = [];
  const visit = (value: unknown, key: string): void => {
    if (typeof value === "string") {
      if (/path|file|target|cwd|dir/i.test(key)) found.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) visit(item, key);
    } else if (typeof value === "object" && value !== null) {
      for (const [k, v] of Object.entries(value)) visit(v, k);
    }
  };
  visit(parsed, "");
  return found;
}

/** Commands whose text names a protected file, e.g. `cat .env`. */
export function commandTouchesProtected(command: string): boolean {
  return command
    .split(/[\s;|&<>()'"`=]+/)
    .filter((word) => word !== "")
    .some((word) => isProtectedPath(word));
}

/** What a redaction pass withheld, for the notice the reader is shown. */
export interface RedactionSummary {
  secrets: number;
  protectedCalls: number;
}

/** Whether a call's arguments reach a protected path, by name or by the organization's patterns. */
export function callTouchesProtected(
  name: string,
  argumentsText: string,
  patterns: readonly string[] = [],
): boolean {
  const paths = pathsIn(argumentsText);
  if (paths.some((path) => isProtectedPath(path) || coveredBy(path, patterns))) return true;
  // A replay frame can cut a call's JSON off mid-string. Still recognize the
  // path keys that were already received; erring toward withholding is the
  // safe side for a share or handoff.
  const partialPaths = [
    ...argumentsText.matchAll(/"([^"]*(?:path|file|target|cwd|dir)[^"]*)"\s*:\s*"([^"]*)/gi),
  ].map((match) => match[2] ?? "");
  if (partialPaths.some((path) => isProtectedPath(path) || coveredBy(path, patterns))) return true;
  if (/shell|command|exec|run/i.test(name)) {
    let command = argumentsText;
    try {
      const parsed = JSON.parse(argumentsText) as { command?: unknown };
      if (typeof parsed.command === "string") command = parsed.command;
    } catch {
      // Arguments cut short by the uploader's cap: judge the raw text.
    }
    if (commandTouchesProtected(command)) return true;
    if (patterns.length > 0) {
      const words = command.split(/[\s;|&<>()'"`=]+/).filter((word) => word !== "");
      if (words.some((word) => coveredBy(word, patterns))) return true;
    }
  }
  return false;
}

/**
 * Redacts a replay stream (ADR 0027 frame shapes) for a share: secrets are
 * masked in every text, and a tool call on a protected path loses both its
 * arguments and the result that answers it. Results answer calls in the
 * order the calls were made, which is how the frames are paired.
 */
export function redactReplayFrames<T extends { seq: number; kind: string; body: unknown }>(
  frames: readonly T[],
  patterns: readonly string[] = [],
): { frames: T[]; summary: RedactionSummary } {
  const summary: RedactionSummary = { secrets: 0, protectedCalls: 0 };
  /** Hidden state per open call; id-less results of older streams still pair in call order. */
  let pending = new Map<string, boolean>();
  let fifo: { id: string | undefined; hidden: boolean }[] = [];
  const mask = (text: unknown): unknown => {
    if (typeof text !== "string") return text;
    const masked = redactSecrets(text);
    summary.secrets += masked.count;
    return masked.text;
  };
  const out = frames.map((frame) => {
    const body = frame.body as Record<string, unknown> | null;
    if (typeof body !== "object" || body === null) return frame;
    if (frame.kind === "assistant" && Array.isArray(body.parts)) {
      pending = new Map();
      fifo = [];
      const parts = body.parts.map((part: unknown) => {
        const piece = part as Record<string, unknown>;
        if (piece?.type === "tool_call") {
          const name = typeof piece.name === "string" ? piece.name : "";
          const args = typeof piece.text === "string" ? piece.text : "";
          // Once the arguments were cut off there is no complete path or command
          // left to judge, so a truncated call is withheld even when the visible
          // prefix looks harmless.
          const hidden = piece.truncated === true || callTouchesProtected(name, args, patterns);
          const id = typeof piece.id === "string" && piece.id !== "" ? piece.id : undefined;
          if (id !== undefined) pending.set(id, hidden);
          fifo.push({ id, hidden });
          if (hidden) {
            summary.protectedCalls += 1;
            return { ...piece, text: WITHHELD };
          }
          return { ...piece, text: mask(piece.text) };
        }
        if (piece?.type === "text") return { ...piece, text: mask(piece.text) };
        return piece;
      });
      return { ...frame, body: { ...body, parts } };
    }
    if (frame.kind === "tool_result") {
      const explicit =
        typeof body.toolCallId === "string" && body.toolCallId !== "" ? body.toolCallId : undefined;
      // An explicit result that answers no open call may belong to a missing or
      // altered frame; withhold it rather than guess that it is harmless.
      let hidden: boolean;
      if (explicit === undefined) {
        hidden = fifo.shift()?.hidden === true;
      } else {
        hidden = pending.get(explicit) !== false;
        pending.delete(explicit);
        const at = fifo.findIndex((entry) => entry.id === explicit);
        if (at >= 0) fifo.splice(at, 1);
      }
      return { ...frame, body: { ...body, text: hidden ? WITHHELD : mask(body.text) } };
    }
    if (typeof body.text === "string")
      return { ...frame, body: { ...body, text: mask(body.text) } };
    return frame;
  });
  return { frames: out, summary };
}
