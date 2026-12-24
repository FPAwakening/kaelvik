import { describe, expect, it } from "vitest";
import type { GroupDraft } from "../groups.js";
import { makeGroup, nextReplies, transitionGroup } from "./group-domain.js";
import { appendMeetingMinutes, meetingReturn } from "./group-meeting.js";

const catalog = {
  models: [{ id: "m1", name: "Fixture" }],
  main: "m1",
  childModel: "m1",
  writable: true,
};
const draft: GroupDraft = {
  title: "Design",
  scene: "Review the evidence",
  leader: "a",
  members: [
    { id: "a", name: "Coordinator", duty: "Discuss", model: "m1", capability: "discussion" },
    { id: "b", name: "Reviewer", duty: "Review", model: "m1", capability: "read" },
  ],
};

describe("linked meeting minutes", () => {
  it("returns to the original topic exactly once even after the group has moved on", () => {
    const g = makeGroup(draft, catalog);
    const origin = { group: g.id, topic: g.topic, scope: "project account policy" };
    transitionGroup(g, { type: "topic", title: "New topic" }, catalog);
    const newTopic = g.topic;
    const result = appendMeetingMinutes(g, origin, "meeting-a", 4, "Confirmed minutes");
    expect(result.already).toBe(false);
    expect(g.topic).toBe(newTopic);
    expect(g.messages).toHaveLength(1);
    expect(g.messages[0]).toMatchObject({
      id: result.message,
      topic: origin.topic,
      text: "Confirmed minutes",
      targets: [],
      state: "done",
      meeting: { id: "meeting-a", revision: 4 },
    });
    expect(nextReplies(g)).toEqual([]);
    expect(g.tasks).toEqual([]);
    expect(appendMeetingMinutes(g, origin, "meeting-a", 8, "Replacement")).toEqual({
      ...result,
      already: true,
    });
    expect(g.messages[0]?.text).toBe("Confirmed minutes");
    expect(meetingReturn(g, origin, "meeting-a")).toMatchObject({ ...result, already: true });
    expect(JSON.stringify(result)).not.toContain(origin.scope);
  });
  it("rejects a foreign group, foreign topic, an archived recipient, and oversized material", () => {
    const g = makeGroup(draft, catalog);
    const other = makeGroup(draft, catalog);
    const origin = { group: g.id, topic: g.topic, scope: "scope" };
    expect(() => appendMeetingMinutes(other, origin, "meeting", 1, "minutes")).toThrow();
    expect(() =>
      appendMeetingMinutes(g, { ...origin, topic: other.topic }, "meeting", 1, "minutes"),
    ).toThrow();
    expect(() => appendMeetingMinutes(g, origin, "meeting", 1, "a".repeat(8001))).toThrow();
    expect(() => appendMeetingMinutes(g, origin, "meeting", 0, "minutes")).toThrow();
    transitionGroup(g, { type: "archive" }, catalog);
    expect(() => appendMeetingMinutes(g, origin, "meeting", 1, "minutes")).toThrow();
    expect(g.messages).toEqual([]);
  });
});
