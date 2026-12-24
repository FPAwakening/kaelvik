import type { MessageKey } from "@kaelvik/i18n";
import {
  type ExtensionPolicy,
  type ExtensionType,
  type Gate,
  isNetworkPattern,
  type NetworkPolicy,
  type PolicyVersion,
  type Procedure,
  type ProcedureStep,
  parseExtensionPolicy,
  parseProcedures,
} from "@kaelvik/protocol";
import { t } from "./i18n.js";

/** A starting point for an organization that has published nothing yet. */
export const starter = (): Procedure[] => [
  {
    id: "fix-defect",
    title: t("admin.pr.starter"),
    steps: [
      {
        title: t("admin.pr.starter.locate"),
        tools: ["file_read", "file_list", "file_search", "file_find"],
        prompt:
          "Investigate by reading only. Report the symptom, the root cause and the files involved. Change nothing.",
      },
      {
        title: t("admin.pr.starter.plan"),
        tools: ["file_read", "file_list", "file_search", "file_find"],
        prompt: "Propose the fix as a numbered list of changes, naming files. Change nothing yet.",
      },
      {
        title: t("admin.pr.starter.fix"),
        tools: ["file_read", "file_list", "file_search", "file_find", "file_edit", "file_write"],
        prompt: "Make the approved changes, and only those. Do not run commands.",
      },
      {
        title: t("admin.pr.starter.verify"),
        tools: ["file_read", "file_list", "file_search", "file_find", "shell_run"],
        prompt:
          "Verify the fix by running the relevant tests or commands. Report what you ran and the result. Change no files.",
      },
    ],
  },
];

export const NEW_STEP: ProcedureStep = {
  title: "",
  tools: ["file_read", "file_list", "file_search", "file_find"],
  prompt: "",
};

/** What is wrong with the draft, in the console's language, or nothing. */
export function problemWith(draft: Procedure[]): string | undefined {
  const ids = new Set<string>();
  for (const [index, procedure] of draft.entries()) {
    const name = procedure.title.trim() || t("admin.pr.p.unnamed", { n: index + 1 });
    if (procedure.title.trim() === "") return t("admin.pr.p.noTitle", { name });
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(procedure.id)) {
      return t("admin.pr.p.idBad", { name });
    }
    if (ids.has(procedure.id)) return t("admin.pr.p.idDup", { id: procedure.id });
    ids.add(procedure.id);
    if (procedure.steps.length === 0) return t("admin.pr.p.noSteps", { name });
    for (const [at, step] of procedure.steps.entries()) {
      if (step.title.trim() === "") return t("admin.pr.p.stepNoTitle", { name, n: at + 1 });
      if (step.prompt.trim() === "")
        return t("admin.pr.p.stepNoPrompt", { name, step: step.title });
    }
  }
  return undefined;
}

export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Whether a custom-rule pattern compiles — flagged in the row before publish. */
export const regexOk = (pattern: string): boolean => {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
};

/** The network rules as they are edited: which kind, and the list as typed, one destination per line. */
export interface NetworkDraft {
  /** "builtin" leaves the choice to the desktop's built-in list. */
  choice: "builtin" | "allowlist" | "open";
  text: string;
}

export const editable = (network: NetworkPolicy | undefined): NetworkDraft =>
  network === undefined
    ? { choice: "builtin", text: "" }
    : { choice: network.mode, text: network.allow.join("\n") };

export const destinations = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line !== "");

export const published = (draft: NetworkDraft): NetworkPolicy | undefined =>
  draft.choice === "builtin"
    ? undefined
    : // The list rides under "open" too: it stops restricting nothing (the
      // mode still permits everything) and keeps feeding the outbound
      // masking's pool of internal hostnames (DLP).
      { mode: draft.choice, allow: destinations(draft.text) };

export function gateProblem(gates: Gate[]): string | undefined {
  const at = gates.findIndex((gate) => gate.title.trim() === "" || gate.command.trim() === "");
  return at < 0 ? undefined : t("admin.pr.p.gate", { n: at + 1 });
}

export type McpServerDraft = {
  name: string;
  command: string;
  identity?: "user";
  /** ADR 0090: a workspace subdirectory the server stays inside; absent means the whole workspace. */
  dir?: string;
  /** ADR 0090: the server's own network allowlist; absent means the command rules. */
  network?: string[];
};
export type OrgHookDraft = {
  event:
    | "before_tool"
    | "after_tool"
    | "stop"
    | "prompt"
    | "session_start"
    | "pre_compact"
    | "subagent_stop";
  match: string;
  command: string;
};

export function hookProblem(hooks: OrgHookDraft[]): string | undefined {
  const at = hooks.findIndex((hook) => hook.command.trim() === "");
  return at < 0 ? undefined : t("admin.pr.p.hook", { n: at + 1 });
}

/**
 * A project's overrides as the editor holds them. `null` means the field
 * stays with the organization; a value — even an empty list — replaces it.
 * `procedures`/`permissions` stay JSON: they nest whole editors of their own.
 */
export interface ProjectDraft {
  key: string;
  recordSessions: "inherit" | "on" | "off";
  /** The outbound-masking rule: "inherit" follows the organization's, the rest replace it. */
  dlp: "inherit" | "off" | "secrets" | "secrets-mapped" | "full" | "full-mapped";
  standards: string;
  networkChoice: "inherit" | "allowlist" | "open";
  networkText: string;
  gates: Gate[] | null;
  /** The project's own standard checks; they compose onto the layers above, never replace them. */
  checks: Gate[];
  servers: McpServerDraft[] | null;
  hooks: OrgHookDraft[] | null;
  proceduresJson: string;
  permissionsJson: string;
}

/** A custom masking rule as the editor holds it. */
export interface DlpCustomRule {
  name: string;
  pattern: string;
  group?: number;
  insensitive?: boolean;
}

export interface DlpCustomDraft {
  ref: string;
  name: string;
  pattern: string;
  group: number;
  insensitive: boolean;
}

/** One internal-host entry as editors keep it: `name` or `*.name`, an optional port. */
export const HOST_LIKE = /^(\*\.)?[a-zA-Z0-9][a-zA-Z0-9.-]*(:[0-9]{1,5})?$/;

export interface DepartmentDraft {
  name: string;
  standards: string;
  dailyTokens: number;
  /** The department's own standard checks; they compose onto the organization's, never replace them. */
  checks: Gate[];
}

export const NEW_PROJECT: ProjectDraft = {
  key: "",
  recordSessions: "inherit",
  dlp: "inherit",
  standards: "",
  networkChoice: "inherit",
  networkText: "",
  gates: null,
  checks: [],
  servers: null,
  hooks: null,
  proceduresJson: "",
  permissionsJson: "",
};

export type ProjectRules = NonNullable<PolicyVersion["projects"]>[string];

export function projectDraftOf(key: string, rules: ProjectRules): ProjectDraft {
  const held = (rules ?? {}) as {
    recordSessions?: boolean;
    dlp?: { scope?: string; restore?: boolean };
    standards?: string;
    network?: NetworkPolicy;
    gates?: Gate[];
    checks?: Gate[];
    mcpServers?: McpServerDraft[];
    hooks?: { event: OrgHookDraft["event"]; match?: string; command: string }[];
    procedures?: unknown;
    permissions?: unknown;
  };
  return {
    key,
    recordSessions:
      held.recordSessions === undefined ? "inherit" : held.recordSessions ? "on" : "off",
    dlp:
      held.dlp === undefined
        ? "inherit"
        : held.dlp.scope === "off"
          ? "off"
          : (`${held.dlp.scope === "secrets" ? "secrets" : "full"}${held.dlp.restore === true ? "-mapped" : ""}` as ProjectDraft["dlp"]),
    standards: held.standards ?? "",
    networkChoice:
      held.network === undefined ? "inherit" : held.network.mode === "open" ? "open" : "allowlist",
    networkText: (held.network?.allow ?? []).join("\n"),
    gates: held.gates === undefined ? null : held.gates.map((gate) => ({ ...gate })),
    checks: (held.checks ?? []).map((gate) => ({ ...gate })),
    servers:
      held.mcpServers === undefined ? null : held.mcpServers.map((server) => ({ ...server })),
    hooks:
      held.hooks === undefined
        ? null
        : held.hooks.map((hook) => ({ ...hook, match: hook.match ?? "" })),
    proceduresJson: held.procedures === undefined ? "" : JSON.stringify(held.procedures, null, 2),
    permissionsJson:
      held.permissions === undefined ? "" : JSON.stringify(held.permissions, null, 2),
  };
}

/** Back into the shape a published version stores; an empty rules object is dropped. */
export function projectJson(draft: ProjectDraft): Record<string, unknown> {
  return {
    ...(draft.standards.trim() === "" ? {} : { standards: draft.standards }),
    ...(draft.recordSessions === "inherit"
      ? {}
      : { recordSessions: draft.recordSessions === "on" }),
    ...(draft.dlp === "inherit"
      ? {}
      : draft.dlp === "off"
        ? { dlp: { scope: "off", restore: false } }
        : {
            dlp: {
              scope: draft.dlp.startsWith("secrets") ? "secrets" : "full",
              restore: draft.dlp.endsWith("-mapped"),
            },
          }),
    ...(draft.networkChoice === "inherit"
      ? {}
      : {
          network: {
            mode: draft.networkChoice,
            allow: destinations(draft.networkText),
          },
        }),
    ...(draft.gates === null ? {} : { gates: draft.gates }),
    ...(draft.checks.length === 0 ? {} : { checks: draft.checks }),
    ...(draft.servers === null ? {} : { mcpServers: draft.servers }),
    ...(draft.hooks === null
      ? {}
      : {
          hooks: draft.hooks.map((hook) => ({
            event: hook.event,
            ...(hook.match.trim() === "" ? {} : { match: hook.match.trim() }),
            command: hook.command,
          })),
        }),
    ...(draft.proceduresJson.trim() === "" ? {} : { procedures: JSON.parse(draft.proceduresJson) }),
    ...(draft.permissionsJson.trim() === ""
      ? {}
      : { permissions: JSON.parse(draft.permissionsJson) }),
  };
}

export function projectsObject(projects: ProjectDraft[]): Record<string, object> {
  const result: Record<string, object> = {};
  for (const draft of projects) {
    const rules = projectJson(draft);
    if (Object.keys(rules).length > 0) result[draft.key.trim().toLowerCase()] = rules;
  }
  return result;
}

export function departmentsObject(
  departments: DepartmentDraft[],
): Record<string, { standards?: string; dailyTokens?: number; checks?: Gate[] }> {
  const result: Record<string, { standards?: string; dailyTokens?: number; checks?: Gate[] }> = {};
  for (const draft of departments) {
    result[draft.name.trim()] = {
      ...(draft.standards.trim() === "" ? {} : { standards: draft.standards }),
      ...(draft.dailyTokens <= 0 ? {} : { dailyTokens: draft.dailyTokens }),
      ...(draft.checks.length === 0 ? {} : { checks: draft.checks }),
    };
  }
  return result;
}

export function projectsProblem(projects: ProjectDraft[]): string | undefined {
  const seen = new Set<string>();
  for (const [at, draft] of projects.entries()) {
    const key = draft.key.trim().toLowerCase();
    const label = key === "" ? t("admin.pr.p.projN", { n: at + 1 }) : key;
    if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(key)) {
      return t("admin.pr.p.projKey", { key: draft.key.trim() || String(at + 1) });
    }
    if (seen.has(key)) return t("admin.pr.p.projDup", { key });
    seen.add(key);
    if (Object.keys(projectJson(draft)).length === 0) {
      return t("admin.pr.p.projEmpty", { key: label });
    }
    if (draft.networkChoice !== "inherit") {
      const bad = destinations(draft.networkText).find((line) => !isNetworkPattern(line));
      if (bad !== undefined) return t("admin.pr.p.host", { host: bad });
    }
    const nested =
      (draft.gates === null ? undefined : gateProblem(draft.gates)) ??
      gateProblem(draft.checks) ??
      (draft.servers === null ? undefined : serverProblem(draft.servers)) ??
      (draft.hooks === null ? undefined : hookProblem(draft.hooks));
    if (nested !== undefined) return `${label}: ${nested}`;
    for (const [field, text] of [
      ["procedures", draft.proceduresJson],
      ["permissions", draft.permissionsJson],
    ] as const) {
      if (text.trim() === "") continue;
      try {
        const parsed = JSON.parse(text) as unknown;
        if (field === "procedures") {
          const problem = parseProcedures(parsed);
          if (typeof problem === "string") return `${label} procedures: ${problem}`;
        } else if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return t("admin.pr.p.projFieldJson", { key: label, field });
        }
      } catch {
        return t("admin.pr.p.projFieldJson", { key: label, field });
      }
    }
  }
  return undefined;
}

export function departmentsProblem(departments: DepartmentDraft[]): string | undefined {
  const seen = new Set<string>();
  for (const draft of departments) {
    const name = draft.name.trim();
    if (name === "" || name.length > 50) return t("admin.pr.p.deptName", { name });
    if (seen.has(name)) return t("admin.pr.p.deptDup", { name });
    seen.add(name);
    if (draft.standards.trim() === "" && draft.dailyTokens <= 0 && draft.checks.length === 0) {
      return t("admin.pr.p.deptEmpty", { name });
    }
    const nested = gateProblem(draft.checks);
    if (nested !== undefined) return `${name}: ${nested}`;
  }
  return undefined;
}

export const EXTENSION_LABELS: Record<ExtensionType, MessageKey> = {
  "hero-card": "admin.pr.ext.hero",
  theme: "admin.pr.ext.theme",
  skill: "admin.pr.ext.skill",
  mcp: "admin.pr.ext.mcp",
  integration: "ext.point.integration",
  sop: "admin.pr.ext.sop",
  hook: "ext.point.hook",
  subagent: "ext.point.subagent",
};

/** The extension market rules as edited: a switch, the kinds allowed, and the sources as JSON. */
export interface ExtensionDraft {
  disabled: boolean;
  /** Every kind when "all"; otherwise only those listed. */
  types: "all" | ExtensionType[];
  sourcesText: string;
}

export function extensionDraft(policy: ExtensionPolicy | undefined): ExtensionDraft {
  return {
    disabled: policy?.disabled === true,
    types: policy?.types ?? "all",
    sourcesText: policy?.sources === undefined ? "" : JSON.stringify(policy.sources, null, 2),
  };
}

/** What the draft publishes, or a sentence saying what is wrong with it. */
export function extensionPolicy(draft: ExtensionDraft): ExtensionPolicy | string {
  let sources: unknown;
  if (draft.sourcesText.trim() !== "") {
    try {
      sources = JSON.parse(draft.sourcesText);
    } catch {
      return t("admin.pr.p.marketJson");
    }
  }
  const parsed = parseExtensionPolicy({
    ...(draft.disabled ? { disabled: true } : {}),
    ...(sources === undefined ? {} : { sources }),
    ...(draft.types === "all" ? {} : { types: draft.types }),
  });
  return typeof parsed === "string" ? t("admin.pr.p.market", { error: parsed }) : parsed;
}

export function serverProblem(servers: McpServerDraft[]): string | undefined {
  const at = servers.findIndex(
    (server) => server.name.trim() === "" || server.command.trim() === "",
  );
  return at < 0 ? undefined : t("admin.pr.p.server", { n: at + 1 });
}

export function networkProblem(draft: NetworkDraft): string | undefined {
  if (draft.choice === "builtin") return undefined;
  const bad = destinations(draft.text).find((line) => !isNetworkPattern(line));
  return bad === undefined ? undefined : t("admin.pr.p.host", { host: bad });
}
