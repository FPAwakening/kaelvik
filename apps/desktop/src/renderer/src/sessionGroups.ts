import type { MessageKey } from "@kaelvik/i18n";
import type { SessionSummary } from "../../shared.js";

export interface SessionGroup {
  key: string;
  label?: MessageKey;
  sessions: SessionSummary[];
}

const DAY = 24 * 60 * 60 * 1000;

/**
 * Sorts the conversation list into pinned ones, then by how recent they are;
 * archived ones are counted apart and only listed when asked for.
 */
export function groupSessions(
  sessions: readonly SessionSummary[],
  now: number,
  showArchived: boolean,
): { groups: SessionGroup[]; archived: number } {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const today = midnight.getTime();
  const buckets: SessionGroup[] = [
    { key: "pinned", label: "sl.group.pinned", sessions: [] },
    { key: "today", label: "sl.group.today", sessions: [] },
    { key: "yesterday", label: "sl.group.yesterday", sessions: [] },
    { key: "week", label: "sl.group.week", sessions: [] },
    { key: "older", label: "sl.group.older", sessions: [] },
    { key: "archived", label: "sl.archived", sessions: [] },
  ];
  const at = (key: string) => buckets.find((group) => group.key === key) as SessionGroup;
  let archived = 0;
  for (const session of sessions) {
    if (session.archived === true) {
      archived += 1;
      if (showArchived) at("archived").sessions.push(session);
      continue;
    }
    // One still at work stays at the top of today's, whatever its date says.
    const when = session.state !== undefined ? now : session.updatedAt;
    at(
      session.pinned === true
        ? "pinned"
        : when >= today
          ? "today"
          : when >= today - DAY
            ? "yesterday"
            : when >= today - 7 * DAY
              ? "week"
              : "older",
    ).sessions.push(session);
  }
  for (const group of buckets) group.sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  return { groups: buckets.filter((group) => group.sessions.length > 0), archived };
}
