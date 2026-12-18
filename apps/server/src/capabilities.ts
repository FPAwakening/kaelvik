/**
 * Administrative capabilities (ADR 0081): the vocabulary roles and grants
 * are made of. Each names a real guarded surface; guards and services check
 * these, never the two directory roles, so that granted capability sets can
 * be thinner than "administrator".
 */
export type Capability =
  | "console.read"
  | "policy.manage"
  | "audit.read"
  | "replay.read"
  | "members.manage"
  | "projects.manage"
  | "approvals.decide"
  | "runner.manage"
  | "models.manage"
  | "knowledge.manage"
  | "agent.use";

export const ALL_CAPABILITIES: readonly Capability[] = [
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
];

/**
 * The base package a directory role carries before grants are added
 * (ADR 0081). Grants can only widen this: a member with a grant for
 * `audit.read` keeps `agent.use`; there is no capability subtraction.
 */
export function roleCapabilities(role: string): readonly Capability[] {
  return role === "admin" ? ALL_CAPABILITIES : ["agent.use"];
}
