import { t } from "./i18n.js";

export interface RunnerSchedule {
  id: string;
  repo: string;
  prompt: string;
  cron: string;
  creatorLogin: string;
  enabled: boolean;
  nextRunAt: number | null;
  createdAt: number;
}

import type {
  AdoptionStats,
  AuditRecord,
  AuditSummary,
  AuthMethods,
  DeviceSignIn,
  DeviceSignInResult,
  ExtensionPolicy,
  Gate,
  Invitation,
  Member,
  ModelCost,
  ModelUsage,
  NetworkPolicy,
  OrgApproval,
  OrgDevice,
  OrgModel,
  Overview,
  PermissionPolicy,
  PolicyDlp,
  PolicyVersion,
  Procedure,
  Project,
  ProjectRole,
  ProjectUsage,
  ReviewJob,
  RunnerTask,
  SessionUser,
  UsageDay,
} from "@kaelvik/protocol";

/** A refusal from the control plane, with the sentence it gave. */
export class ApiFailure extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/**
 * Calls the control plane. The session lives in a cookie this page cannot
 * read; requests that change something carry a header that tells the server
 * they came from this console rather than from another site.
 */
async function call<T>(
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(path, {
    method,
    credentials: "same-origin",
    ...(signal === undefined ? {} : { signal }),
    headers: {
      ...(method === "GET" ? {} : { "x-kaelvik-request": "1" }),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  if (!response.ok) {
    let failure: { code?: string; message?: string } = {};
    try {
      failure = JSON.parse(text) ?? {};
    } catch {
      // A proxy may return HTML; keep the HTTP status for authentication and retry.
    }
    throw new ApiFailure(
      response.status,
      failure.code ?? "error",
      failure.message ?? t("admin.api.failed", { status: response.status }),
    );
  }
  return (text === "" ? undefined : JSON.parse(text)) as T;
}

const read =
  <T>(path: string) =>
  (signal?: AbortSignal) =>
    call<T>("GET", path, undefined, signal);

/** What the audit page can narrow the record down to. */
export interface AuditFilters {
  actor?: string | undefined;
  decision?: string | undefined;
  tool?: string | undefined;
  project?: string | undefined;
  text?: string | undefined;
  since?: number | undefined;
  until?: number | undefined;
}

export function auditParams(filters: AuditFilters): URLSearchParams {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(filters)) {
    if (value !== undefined && value !== "") params.set(name, String(value));
  }
  return params;
}

export interface AuditPage {
  events: AuditRecord[];
  /** Pass as `before` to get the next, older page; absent on the last. */
  next?: number;
}

/** One ticket the configured tracker lists (FR-GIT-06). */
export interface Ticket {
  key: string;
  title: string;
  status: string;
  url: string;
  detail: string;
  assignee: string;
}

/** One knowledge-base entry as the console lists it (FR-KB-02). */
export interface KnowledgeDoc {
  id: string;
  kind: "doc" | "spec" | "mr";
  title: string;
  url: string;
  projects: string[];
  departments: string[];
  addedBy: string;
  createdAt: number;
}

export const api = {
  me: read<SessionUser>("/v1/auth/session"),
  authMethods: read<AuthMethods>("/v1/auth/methods"),
  startSignIn: () => call<DeviceSignIn>("POST", "/v1/auth/device/start"),
  pollSignIn: (handle: string) =>
    call<DeviceSignInResult>("POST", "/v1/auth/device/poll", { handle, browser: true }),
  signInPassword: (login: string, password: string) =>
    call<{ status: "ok"; user: SessionUser }>("POST", "/v1/auth/password", {
      login,
      password,
      browser: true,
    }),
  signInEmergency: (token: string) =>
    call<{ status: "ok"; user: SessionUser }>("POST", "/v1/auth/emergency", { token }),
  changeOwnPassword: (currentPassword: string, newPassword: string) =>
    call<void>("POST", "/v1/auth/password/change", { currentPassword, newPassword }),
  signOut: () => call<void>("POST", "/v1/auth/logout"),

  members: read<{ members: Member[]; invitations: Invitation[] }>("/v1/admin/members"),
  createAccount: (input: {
    login: string;
    name?: string;
    password: string;
    role: Member["role"];
    department?: string;
  }) => call<Member>("POST", "/v1/admin/accounts", input),
  resetMemberPassword: (id: string, password: string) =>
    call<void>("POST", `/v1/admin/members/${encodeURIComponent(id)}/password`, { password }),
  invite: (login: string, role: Member["role"]) =>
    call<void>("POST", "/v1/admin/invitations", { login, role }),
  uninvite: (login: string) =>
    call<void>("DELETE", `/v1/admin/invitations/${encodeURIComponent(login)}`),
  updateMember: (
    id: string,
    change: {
      name?: string;
      role?: Member["role"];
      status?: Member["status"];
      department?: string;
      feishuOpenId?: string | null;
      wecomUserId?: string | null;
      dingtalkUserId?: string | null;
    },
  ) => call<void>("POST", `/v1/admin/members/${encodeURIComponent(id)}`, change),
  signOutMember: (id: string) =>
    call<void>("POST", `/v1/admin/members/${encodeURIComponent(id)}/signout`),
  devices: () => call<OrgDevice[]>("GET", "/v1/admin/devices"),
  revokeDevice: (id: string) =>
    call<void>("POST", `/v1/admin/devices/${encodeURIComponent(id)}/revoke`),

  audit: (query: AuditFilters & { before?: number }) => {
    const params = auditParams(query);
    params.set("limit", "50");
    if (query.before !== undefined) params.set("before", String(query.before));
    return call<AuditPage>("GET", `/v1/admin/audit/events?${params}`);
  },
  auditSummary: (filters: AuditFilters) =>
    call<AuditSummary>("GET", `/v1/admin/audit/summary?${auditParams(filters)}`),
  /** One conversation's records in the order they happened. */
  auditTimeline: (device: string, log: string, after?: number) => {
    const params = new URLSearchParams({ device, log, order: "asc", limit: "500" });
    if (after !== undefined) params.set("after", String(after));
    return call<AuditPage>("GET", `/v1/admin/audit/events?${params}`);
  },
  policyVersions: () => call<PolicyVersion[]>("GET", "/v1/admin/policy/versions"),
  /** `basedOn` is the version the edit started from; the server refuses if a newer one exists. */
  publishPolicy: (
    policy: {
      procedures: Procedure[];
      network?: NetworkPolicy;
      browserNetwork?: {
        agent?: "enforced" | "open" | "member";
        human?: "enforced" | "open" | "member";
      };
      gates: Gate[];
      checks?: Gate[];
      standards: string;
      mcpServers: { name: string; command: string; identity?: "user" }[];
      hooks: {
        event:
          | "before_tool"
          | "after_tool"
          | "stop"
          | "prompt"
          | "session_start"
          | "pre_compact"
          | "subagent_stop";
        match?: string;
        command: string;
      }[];
      projects: Record<string, object>;
      departments: Record<string, { standards?: string; dailyTokens?: number; checks?: Gate[] }>;
      extensions: ExtensionPolicy;
      permissions?: PermissionPolicy;
      requireBoundDevices?: boolean;
      recordSessions?: boolean;
      dlp?: PolicyDlp | { scope: string; restore: boolean; rules?: object };
    },
    basedOn: number,
  ) => call<{ version: number }>("POST", "/v1/admin/policy", { ...policy, basedOn }),
  overview: read<Overview>("/v1/admin/overview"),
  /** The key desktops check signed policies with, and its fingerprint for people to compare. */
  policyKey: () => call<{ publicKey: string; fingerprint: string }>("GET", "/v1/admin/policy/key"),
  usage: (days: number) => call<ModelUsage[]>("GET", `/v1/admin/usage?days=${days}`),
  modelCosts: (days: number) => call<ModelCost[]>("GET", `/v1/admin/usage/models?days=${days}`),
  projectUsage: (days: number) =>
    call<ProjectUsage[]>("GET", `/v1/admin/usage/projects?days=${days}`),
  usageTrend: (days: number) => call<UsageDay[]>("GET", `/v1/admin/usage/trend?days=${days}`),
  adoption: (days: number) => call<AdoptionStats>("GET", `/v1/admin/usage/adoption?days=${days}`),
  knowledge: () => call<KnowledgeDoc[]>("GET", "/v1/admin/knowledge"),
  addKnowledge: (doc: {
    kind: string;
    title: string;
    body: string;
    url?: string;
    projects?: string[];
    departments?: string[];
  }) => call<KnowledgeDoc>("POST", "/v1/admin/knowledge", doc),
  removeKnowledge: (id: string) =>
    call<void>("DELETE", `/v1/admin/knowledge/${encodeURIComponent(id)}`),

  tickets: () => call<{ configured: boolean; tickets: Ticket[] }>("GET", "/v1/admin/tickets"),
  runTicket: (key: string, repo: string, submit?: { base: string; title: string }) =>
    call<RunnerTask>("POST", "/v1/admin/tickets/run", {
      key,
      repo,
      ...(submit === undefined ? {} : { submit }),
    }),

  models: () => call<OrgModel[]>("GET", "/v1/admin/models"),
  saveModel: (model: OrgModel) => call<void>("PUT", "/v1/admin/models", model),
  removeModel: (key: string) => call<void>("DELETE", `/v1/admin/models/${encodeURIComponent(key)}`),
  testModel: (model: OrgModel) =>
    call<{ ok: boolean; status?: number; ms: number; message: string }>(
      "POST",
      "/v1/admin/models/test",
      model,
    ),
  projects: read<Project[]>("/v1/admin/projects"),
  createProject: (key: string, name: string, restricted: boolean, submitApproval: boolean) =>
    call<{ id: string }>("POST", "/v1/admin/projects", { key, name, restricted, submitApproval }),
  restrictProject: (id: string, restricted: boolean) =>
    call<void>("PUT", `/v1/admin/projects/${encodeURIComponent(id)}`, { restricted }),
  submitApprovalProject: (id: string, submitApproval: boolean) =>
    call<void>("PUT", `/v1/admin/projects/${encodeURIComponent(id)}`, { submitApproval }),
  projectDailyTokens: (id: string, dailyTokens: number) =>
    call<void>("PUT", `/v1/admin/projects/${encodeURIComponent(id)}`, { dailyTokens }),
  approvals: read<OrgApproval[]>("/v1/admin/approvals"),
  decideApproval: (id: string, decision: "approved" | "denied") =>
    call<void>("POST", `/v1/admin/approvals/${encodeURIComponent(id)}/decide`, { decision }),
  reviewJobs: read<ReviewJob[]>("/v1/admin/review-jobs"),
  runnerTasks: read<RunnerTask[]>("/v1/admin/runner/tasks"),
  createRunnerTask: (
    repo: string,
    prompt: string,
    submit?: { base: string; title: string },
    assignee?: string,
  ) =>
    call<RunnerTask>("POST", "/v1/admin/runner/tasks", {
      repo,
      prompt,
      ...(submit === undefined ? {} : { submit }),
      ...(assignee === undefined || assignee === "" ? {} : { assignee }),
    }),
  assignRunnerTask: (id: string, assignee: string | null) =>
    call<RunnerTask>("POST", `/v1/admin/runner/tasks/${encodeURIComponent(id)}/assign`, {
      assignee,
    }),
  runnerTaskResult: (id: string) =>
    call<{ result: string }>("GET", `/v1/admin/runner/tasks/${encodeURIComponent(id)}/result`),
  runnerSchedules: read<RunnerSchedule[]>("/v1/admin/runner/tasks/schedules"),
  createRunnerSchedule: (repo: string, prompt: string, cron: string) =>
    call<RunnerSchedule>("POST", "/v1/admin/runner/tasks/schedules", { repo, prompt, cron }),
  pauseRunnerSchedule: (id: string) =>
    call<void>("POST", `/v1/admin/runner/tasks/schedules/${encodeURIComponent(id)}/pause`),
  resumeRunnerSchedule: (id: string) =>
    call<void>("POST", `/v1/admin/runner/tasks/schedules/${encodeURIComponent(id)}/resume`),
  removeRunnerSchedule: (id: string) =>
    call<void>("POST", `/v1/admin/runner/tasks/schedules/${encodeURIComponent(id)}/remove`),
  cancelRunnerTask: (id: string) =>
    call<void>("POST", `/v1/admin/runner/tasks/${encodeURIComponent(id)}/cancel`),
  retryReviewJob: (id: string) =>
    call<void>("POST", `/v1/admin/review-jobs/${encodeURIComponent(id)}/retry`),
  removeProject: (id: string) =>
    call<void>("DELETE", `/v1/admin/projects/${encodeURIComponent(id)}`),
  /** With no role, takes the person out of the project. */
  setProjectMember: (id: string, userId: string, role: ProjectRole | null) =>
    call<void>("POST", `/v1/admin/projects/${encodeURIComponent(id)}/members`, { userId, role }),
  verifyAudit: () =>
    call<{ ok: boolean; count: number; brokenAt?: number; since?: number }>(
      "GET",
      "/v1/admin/audit/verify",
    ),

  // Custom roles, built-in role presets and capability grants (ADR 0081).
  eeRoles: () =>
    call<{ roles: EeOrgRole[] }>("GET", "/v1/admin/roles").then((answer) => answer.roles),
  eeCreateRole: (input: { name: string; basedOn?: string; capabilities: string[] }) =>
    call<EeOrgRole>("POST", "/v1/admin/roles", input),
  eeUpdateRole: (id: string, patch: { name?: string; capabilities?: string[] }) =>
    call<EeOrgRole>("PATCH", `/v1/admin/roles/${encodeURIComponent(id)}`, patch),
  eeDeleteRole: (id: string) => call<void>("DELETE", `/v1/admin/roles/${encodeURIComponent(id)}`),
  eeGrants: () =>
    call<{ grants: EeRoleGrant[] }>("GET", "/v1/admin/grants").then((answer) => answer.grants),
  eeGrant: (input: { user: string; roleId: string; expiresAt?: number; note?: string }) =>
    call<EeRoleGrant>("POST", "/v1/admin/grants", input),
  eeRevokeGrant: (id: string) => call<void>("DELETE", `/v1/admin/grants/${encodeURIComponent(id)}`),
};

/** A custom role as the roles service defines it (ADR 0081). */
export interface EeOrgRole {
  id: string;
  name: string;
  basedOn: string;
  capabilities: string[];
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** A role attached to a member — the grant record, live or revoked. */
export interface EeRoleGrant {
  id: string;
  userId: string;
  login: string;
  roleId: string;
  roleName: string;
  expiresAt: string | null;
  note: string;
  grantedBy: string;
  createdAt: string;
  revokedAt: string | null;
  active: boolean;
}

/**
 * The capability vocabulary roles and grants are made of (ADR 0081). The
 * authoritative list lives in `apps/server/src/capabilities.ts`; it changes
 * with the control plane's guard surfaces, so this copy is kept in step by
 * hand rather than fetched.
 */
export const CAPABILITIES = [
  "console.read",
  "policy.manage",
  "audit.read",
  "replay.read",
  "members.manage",
  "projects.manage",
  "approvals.decide",
  "runner.manage",
  "models.manage",
  "knowledge.manage",
  "agent.use",
] as const;
export type Capability = (typeof CAPABILITIES)[number];
