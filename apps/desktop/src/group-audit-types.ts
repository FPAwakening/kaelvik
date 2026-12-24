import type { GroupMessage, GroupTask } from "./groups.js";

export const groupAuditKinds = [
  "create",
  "edit",
  "send",
  "mode",
  "pause",
  "resume",
  "takeover",
  "archive",
  "retry",
  "topic",
  "selectTopic",
  "budget",
  "decision",
  "retire",
  "task",
  "editTask",
  "editDependencies",
  "approve",
  "accept",
  "stopTask",
  "request.reserve",
  "request.settle",
  "request.fail",
  "task.update",
  "meeting.link",
  "meeting.minutes",
  "recovery",
  "migration",
  "update",
] as const;
export type GroupAuditKind = (typeof groupAuditKinds)[number];

export interface GroupAuditEvent {
  sequence: number;
  revision: number;
  at: number;
  kind: GroupAuditKind;
  topic: string;
  subject?: string;
  messages: { id: string; from?: GroupMessage["state"]; to: GroupMessage["state"] }[];
  tasks: {
    id: string;
    from?: GroupTask["status"];
    to: GroupTask["status"];
    accepted?: boolean;
  }[];
}
export interface GroupAuditPage {
  events: GroupAuditEvent[];
  nextBefore?: number;
}
