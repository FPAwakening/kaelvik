import type { MeetingDraft } from "./meetings.js";

export type GroupMode = "manual" | "auto" | "discussion";
export type GroupCapability = "discussion" | "read" | "write";
export type GroupExecutionMode = "read" | "write" | "plan" | "execute";
export interface GroupMember {
  id: string;
  name: string;
  duty: string;
  model: string;
  capability: GroupCapability;
  /** Host-only sealed identity; omitted from every group IPC view. */
  binding?: string;
  /** Derived public status; never accepted as authorization. */
  needsRebind?: boolean;
  locked?: boolean;
}
export interface GroupDraft {
  title: string;
  scene: string;
  leader: string;
  members: GroupMember[];
}
export interface GroupMessage {
  id: string;
  topic: string;
  at: number;
  sender: string;
  name: string;
  model?: string;
  modelName?: string;
  binding?: string;
  text: string;
  targets: string[];
  quote?: string;
  state: "queued" | "running" | "done" | "failed" | "interrupted";
  error?: string;
  automatic?: boolean;
  depth: number;
  source?: string;
  meeting?: { id: string; revision: number };
  usage?: number;
}
export interface GroupTopic {
  id: string;
  title: string;
  budget: number;
  tokens: number;
  automatic: number;
}
export interface GroupDecision {
  id: string;
  title: string;
  text: string;
  source: string;
  retired: boolean;
}
export interface GroupExecutionTarget {
  branch: string;
  baseline: string;
  policy: number;
  approval: "auto" | "ask";
  modelId: string;
  modelName: string;
  available: boolean;
  authority?: string;
  workspaceVersion?: string;
}
export interface GroupTaskDraft {
  member: string;
  mode: GroupExecutionMode;
  title: string;
  text: string;
  acceptance: string;
  evidence: string;
  source?: string;
  dependsOn: string[];
}
export interface GroupTask extends GroupTaskDraft {
  proposedBy?: string;
  id: string;
  topic: string;
  status: "draft" | "running" | "review" | "done" | "failed" | "unknown";
  target?: GroupExecutionTarget;
  sessionId?: string;
  result?: string;
  accepted?: boolean;
  /** Observed project version of the completed work, not the acceptance click. */
  resultVersion?: string;
  stopRequested?: boolean;
  usage?: number;
}
export type GroupDependencyState =
  | "waiting"
  | "review"
  | "unaccepted"
  | "failed"
  | "unverified"
  | "ready"
  | "invalid";
export function dependencyState(task?: GroupTask): GroupDependencyState {
  if (!task) return "invalid";
  if (task.stopRequested || task.status === "failed") return "failed";
  if (task.status === "review") return "review";
  if (task.status !== "done") return "waiting";
  if (!task.accepted) return "unaccepted";
  return task.resultVersion && /^[0-9a-f]{64}$/.test(task.resultVersion) ? "ready" : "unverified";
}

export interface Group extends GroupDraft {
  id: string;
  revision: number;
  updated: number;
  mode: GroupMode;
  paused: boolean;
  archived: boolean;
  topic: string;
  topics: GroupTopic[];
  messages: GroupMessage[];
  decisions: GroupDecision[];
  tasks: GroupTask[];
}
export interface GroupView {
  storageWarnings?: { id: string }[];
  groups: Group[];
  models: { id: string; name: string }[];
  main: string;
  writable: boolean;
  childModel: string;
}
export type GroupAction =
  | { type: "create"; draft: GroupDraft }
  | { type: "edit"; draft: GroupDraft; confirmedModels?: string[] }
  | {
      type: "send";
      text: string;
      targets: string[];
      quote?: string;
      all?: boolean;
      immediate?: boolean;
    }
  | { type: "mode"; mode: GroupMode }
  | { type: "pause" | "resume" | "takeover" | "archive" }
  | { type: "retry"; message: string }
  | { type: "topic"; title: string }
  | { type: "selectTopic"; topic: string }
  | { type: "budget"; budget: number }
  | { type: "decision"; title: string; text: string; source: string }
  | { type: "retire"; decision: string }
  | { type: "task"; draft: GroupTaskDraft }
  | { type: "editTask"; task: string; draft: GroupTaskDraft }
  | { type: "approve"; task: string; target: GroupExecutionTarget }
  | { type: "accept"; task: string }
  | { type: "stopTask"; task: string };
export type GroupRequest = GroupAction & { project: string; id: string; revision: number };
export interface GroupPreview {
  recipients: { id: string; name: string; model: string; material: string }[];
}
export interface GroupRecommendation {
  members: GroupMember[];
  leader: string;
  fallback: boolean;
}
export interface GroupMeetingMaterial {
  draft: MeetingDraft;
  group: string;
  topic: string;
}

export const GROUP_BUDGET = 60_000;
export const GROUP_HOPS = 3;
export const GROUP_AUTOMATIC = 8;
