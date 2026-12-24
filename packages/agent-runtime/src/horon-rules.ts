import { createHash } from "node:crypto";
import { TOOL_NAMES } from "@kaelvik/protocol";
import { exactHoronFields, horonText, parseHoronJson } from "./horon-json.js";

export interface HoronRulesSnapshot {
  /** SHA-256 declared by the upstream rule export and verified against its canonical rows. */
  version: string;
  /** SHA-256 of the reviewed complete JSON document, including its formatting. */
  digest: string;
  tools: string[];
  guards: { id: number; tool: string; deny: boolean }[];
}

type Role = "plain" | "sensor" | "logic" | "guard";
interface Node {
  id: number;
  role: Role;
  active: boolean;
  activation: "AND" | "OR" | null;
  members: number[];
  inhibitors: number[];
}

const tables = [
  "aliases",
  "compose_members",
  "concepts",
  "inhibitions",
  "sensor_hooks",
  "tool_guards",
] as const;
const roles: Role[] = ["plain", "sensor", "logic", "guard"];
// The browser and MCP policy groups are not actual tool call names.
const tools: ReadonlySet<string> = new Set(
  TOOL_NAMES.filter((tool) => tool !== "browser" && tool !== "mcp"),
);
const hash = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const id = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const row = (value: unknown, width: number): value is unknown[] =>
  Array.isArray(value) && value.length === width;
function requireRule(condition: unknown): asserts condition {
  if (!condition) throw Error("Unsupported Horon rule snapshot");
}
function text(value: unknown, limit: number): value is string {
  return horonText(value, limit) && !/[\r\n]/.test(value);
}

function checkedRows(value: unknown, max: number): unknown[] {
  requireRule(Array.isArray(value) && value.length <= max);
  return value;
}

/** Each supported table is an ordered list of scalar tuples, with fixed ASCII keys.
 * Integers, null and valid Unicode strings have the same compact JSON representation here and upstream.
 */
function versionOf(rules: Record<string, unknown>): string {
  return hash(JSON.stringify(Object.fromEntries(tables.map((table) => [table, rules[table]]))));
}

/** Read the versioned /v1/rules response without calling the endpoint.
 * Dynamic sensors, regex arguments, actions, CHAIN and unknown adapters are all-or-nothing failures.
 */
export function readHoronRules(raw: unknown): HoronRulesSnapshot | undefined {
  try {
    const input = parseHoronJson(raw, true);
    requireRule(typeof raw === "string" && exactHoronFields(input, ["version", "rules"]));
    requireRule(
      typeof input.version === "string" &&
        /^[a-f0-9]{64}$/.test(input.version) &&
        exactHoronFields(input.rules, tables),
    );
    const r = input.rules;
    requireRule(Array.isArray(r.sensor_hooks) && r.sensor_hooks.length === 0);
    const nodes = new Map<number, Node>();
    const names = new Set<string>();
    for (const item of checkedRows(r.concepts, 256)) {
      requireRule(row(item, 7));
      const [n, name, role, active, lifespan, activation, action] = item;
      requireRule(
        id(n) &&
          !nodes.has(n) &&
          text(name, 512) &&
          !names.has(name) &&
          roles.includes(role as Role) &&
          (active === 0 || active === 1) &&
          action === null,
      );
      const staticSensor = role === "sensor" && lifespan === "permanent" && activation === null;
      const plain = role === "plain" && lifespan === null && activation === null && active === 0;
      const gate =
        (role === "logic" || role === "guard") &&
        lifespan === null &&
        (activation === "AND" || activation === "OR") &&
        active === 0;
      requireRule(staticSensor || plain || gate);
      names.add(name);
      nodes.set(n, {
        id: n,
        role: role as Role,
        active: staticSensor && active === 1,
        activation: activation as Node["activation"],
        members: [],
        inhibitors: [],
      });
    }
    const lookup = (n: unknown): Node => {
      requireRule(id(n));
      const node = nodes.get(n);
      requireRule(node);
      return node;
    };
    const indices = new Set<string>();
    for (const item of checkedRows(r.compose_members, 512)) {
      requireRule(row(item, 3));
      const [parent, member, order] = item;
      const p = lookup(parent);
      const m = lookup(member);
      requireRule(
        (p.role === "logic" || p.role === "guard") &&
          count(order) &&
          !indices.has(`${p.id}/${order}`) &&
          !p.members.includes(m.id),
      );
      p.members.push(m.id);
      indices.add(`${p.id}/${order}`);
    }
    for (const item of checkedRows(r.inhibitions, 512)) {
      requireRule(row(item, 3));
      const [target, inhibitor, created] = item;
      const t = lookup(target);
      const i = lookup(inhibitor);
      requireRule(
        (t.role === "logic" || t.role === "guard") &&
          text(created, 128) &&
          !t.inhibitors.includes(i.id),
      );
      t.inhibitors.push(i.id);
    }
    const aliases = new Set<string>();
    for (const item of checkedRows(r.aliases, 512)) {
      requireRule(row(item, 2));
      const [alias, n] = item;
      requireRule(text(alias, 512) && !aliases.has(alias));
      lookup(n);
      aliases.add(alias);
    }
    // All state is finite and immutable. Recursion here can only visit the capped acyclic graph.
    const visiting = new Set<number>();
    const state = new Map<number, boolean>();
    const active = (n: number): boolean => {
      if (state.has(n)) return state.get(n) === true;
      requireRule(!visiting.has(n));
      visiting.add(n);
      const node = lookup(n);
      const members = node.members.map(active);
      const inhibitors = node.inhibitors.map(active);
      const clear = !inhibitors.some(Boolean);
      const result =
        node.role === "sensor"
          ? node.active
          : node.role === "plain"
            ? false
            : clear &&
              members.length > 0 &&
              (node.activation === "AND" ? members.every(Boolean) : members.some(Boolean));
      visiting.delete(n);
      state.set(n, result);
      return result;
    };
    for (const n of nodes.keys()) active(n);
    const guards: HoronRulesSnapshot["guards"] = [];
    const seen = new Set<number>();
    for (const item of checkedRows(r.tool_guards, 128)) {
      requireRule(row(item, 6));
      const [key, n, tool, args, created, adapter] = item;
      requireRule(
        id(key) &&
          !seen.has(key) &&
          lookup(n).role === "guard" &&
          typeof tool === "string" &&
          tools.has(tool) &&
          (args === null || args === "") &&
          text(created, 128) &&
          (adapter === null || adapter === "kaelvik"),
      );
      seen.add(key);
      guards.push({ id: key, tool, deny: !active(n as number) });
    }
    requireRule(guards.length > 0 && versionOf(r) === input.version);
    return {
      version: input.version,
      digest: hash(raw),
      tools: [...new Set(guards.map((g) => g.tool))].sort(),
      guards: guards.sort((a, b) => a.id - b.id),
    };
  } catch {
    return undefined;
  }
}

/** True is an additional denial; false never authorizes the tool. */
export function evaluateHoronRules(snapshot: HoronRulesSnapshot, call: { name: string }): boolean {
  return snapshot.guards.some((guard) => guard.deny && guard.tool === call.name);
}
