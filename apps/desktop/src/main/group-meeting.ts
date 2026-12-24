import { randomUUID } from "node:crypto";
import type { Group } from "../groups.js";
import type { GroupMeetingReturn } from "../meetings.js";
import { ensure } from "./meeting-domain.js";

export type { GroupMeetingReturn } from "../meetings.js";

/** Host-only authority; never serialize this scope into the renderer. */
export interface GroupMeetingOrigin {
  group: string;
  topic: string;
  scope: string;
}

export interface GroupMeetingBridge {
  scope(project: string): string;
  preview(project: string, group: string, topic: string): Promise<string>;
  origin(project: string, group: string, topic: string): Promise<GroupMeetingOrigin>;
  returned(
    project: string,
    origin: GroupMeetingOrigin,
    meeting: string,
  ): Promise<GroupMeetingReturn | undefined>;
  returnMinutes(
    project: string,
    origin: GroupMeetingOrigin,
    meeting: string,
    revision: number,
    text: string,
  ): Promise<GroupMeetingReturn>;
}

export function meetingReturn(g: Group, origin: GroupMeetingOrigin, meeting: string) {
  ensure(g.id === origin.group && g.topics.some((topic) => topic.id === origin.topic), "denied");
  const existing = g.messages.find((m) => m.topic === origin.topic && m.meeting?.id === meeting);
  return existing
    ? { group: g.id, topic: origin.topic, message: existing.id, already: true }
    : undefined;
}

/** A confirmed note is not a speech addressed to a member. No model or task is queued. */
export function appendMeetingMinutes(
  g: Group,
  origin: GroupMeetingOrigin,
  meeting: string,
  revision: number,
  text: string,
): GroupMeetingReturn {
  const exists = meetingReturn(g, origin, meeting);
  if (exists) return exists;
  ensure(!g.archived, "denied");
  ensure(typeof text === "string" && text.trim() && text.length <= 8000);
  ensure(Number.isSafeInteger(revision) && revision > 0);
  const message = randomUUID();
  g.messages.push({
    id: message,
    topic: origin.topic,
    at: Date.now(),
    sender: "user",
    name: "",
    text,
    state: "done",
    targets: [],
    depth: 0,
    meeting: { id: meeting, revision },
  });
  return { group: g.id, topic: origin.topic, message, already: false };
}
