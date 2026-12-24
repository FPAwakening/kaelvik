import type {
  GroupHeader,
  GroupHistoryContext,
  GroupHistoryLocation,
  GroupHistoryPage,
  GroupHistoryRequest,
} from "../group-history.js";
import type { Group, GroupMessage } from "../groups.js";
import { handle, runForProject } from "./context.js";
import type { GroupRecords } from "./group-records.js";
import type { Host } from "./host.js";
import { ensure } from "./meeting-domain.js";
import { meetingGuard } from "./meeting-model.js";

const PAGE = 20;
// Even a query with no hits yields after this many candidate rows.
const SCAN = 256;
const CONTEXT = 4;
const CONTEXT_TEXT = 16000;
type Mask = (text: string) => string;
const key = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 128;

export function groupHeaders(groups: Group[], mask: Mask): GroupHeader[] {
  return groups.map((g) => ({
    id: g.id,
    title: mask(g.title),
    updated: g.updated,
    archived: g.archived,
  }));
}

function snippet(text: string, query: string) {
  const index = text.toLowerCase().indexOf(query);
  const start = Math.max(0, index - 90);
  const end = Math.min(text.length, start + 320);
  return (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "");
}

export function searchGroupHistory(
  groups: Group[],
  request: GroupHistoryRequest,
  mask: Mask,
): GroupHistoryPage {
  ensure(request && typeof request.query === "string" && request.query.length <= 200);
  const query = request.query.trim().toLowerCase();
  ensure(query.length > 0);
  ensure(request.group === undefined || key(request.group));
  const rows = groups
    .filter((g) => !request.group || g.id === request.group)
    .sort((a, b) => a.id.localeCompare(b.id, "en"));
  ensure(!request.group || rows.length === 1, "stale");
  let groupIndex = 0;
  let messageIndex = (rows[0]?.messages.length ?? 0) - 1;
  if (request.cursor !== undefined) {
    const cursor = request.cursor;
    ensure(
      cursor && key(cursor.group) && Number.isSafeInteger(cursor.before) && cursor.before >= 0,
    );
    groupIndex = rows.findIndex((g) => g.id === cursor.group);
    ensure(groupIndex >= 0, "stale");
    const row = rows[groupIndex];
    ensure(row && cursor.before < row.messages.length, "stale");
    messageIndex = cursor.before;
  }
  const hits: GroupHistoryPage["hits"] = [];
  let examined = 0;
  // Stable group order and reverse append position within each group. A new message
  // does not shift older pages; re-run the query to include new arrivals.
  while (groupIndex < rows.length) {
    const group = rows[groupIndex];
    if (!group) break;
    if (messageIndex < 0) {
      groupIndex++;
      messageIndex = (rows[groupIndex]?.messages.length ?? 0) - 1;
      continue;
    }
    if (examined >= SCAN || hits.length >= PAGE) {
      return { hits, next: { group: group.id, before: messageIndex } };
    }
    const message = group.messages[messageIndex--];
    examined++;
    if (message?.state !== "done") continue;
    const topic = group.topics.find((value) => value.id === message.topic);
    if (!topic) continue;
    // Match the redacted representation, never leak a secret through hit existence.
    const body = mask(message.text);
    const sender = mask(message.name);
    const groupTitle = mask(group.title);
    const topicTitle = mask(topic.title);
    if (![body, sender, groupTitle, topicTitle].some((s) => s.toLowerCase().includes(query)))
      continue;
    hits.push({
      group: group.id,
      topic: topic.id,
      message: message.id,
      groupTitle,
      topicTitle,
      sender,
      at: message.at,
      snippet: snippet(body, query),
    });
  }
  return { hits };
}

export function locateGroupHistory(
  groups: Group[],
  location: GroupHistoryLocation,
  mask: Mask,
): GroupHistoryContext {
  ensure(location && key(location.group) && key(location.topic) && key(location.message));
  const group = groups.find((g) => g.id === location.group);
  const topic = group?.topics.find((t) => t.id === location.topic);
  ensure(group && topic, "stale");
  const index = group.messages.findIndex(
    (m) => m.id === location.message && m.topic === topic.id && m.state === "done",
  );
  ensure(index >= 0, "stale");
  const prior: GroupMessage[] = [];
  const following: GroupMessage[] = [];
  for (let i = index - 1; i >= 0 && prior.length < CONTEXT; i--) {
    const m = group.messages[i];
    if (m?.topic === topic.id && m.state === "done") prior.push(m);
  }
  for (let i = index + 1; i < group.messages.length && following.length < CONTEXT; i++) {
    const m = group.messages[i];
    if (m?.topic === topic.id && m.state === "done") following.push(m);
  }
  const target = group.messages[index];
  ensure(target, "stale");
  return {
    location: { group: group.id, topic: topic.id, message: target.id },
    groupTitle: mask(group.title),
    topicTitle: mask(topic.title),
    messages: [...prior.reverse(), target, ...following].map((m) => {
      const body = mask(m.text);
      return {
        id: m.id,
        sender: mask(m.name),
        at: m.at,
        text: body.slice(0, CONTEXT_TEXT),
        truncated: body.length > CONTEXT_TEXT,
      };
    }),
  };
}

export function registerGroupHistoryIpc(
  host: Host,
  records: (project: string) => GroupRecords,
  check: (store: GroupRecords, project: string) => void,
) {
  async function read<T>(project: string, action: (groups: Group[], mask: Mask) => T): Promise<T> {
    const store = records(project);
    ensure(host.storing(), "denied");
    const groups = await store.list();
    check(store, project);
    ensure(host.storing(), "denied");
    return action(groups, meetingGuard(host).mask);
  }
  handle("groups:headers", (project: string) =>
    runForProject(project, () => read(project, groupHeaders)),
  );
  handle("groups:history", (project: string, request: GroupHistoryRequest) =>
    runForProject(project, () =>
      read(project, (groups, mask) => searchGroupHistory(groups, request, mask)),
    ),
  );
  handle("groups:historyContext", (project: string, location: GroupHistoryLocation) =>
    runForProject(project, () =>
      read(project, (groups, mask) => locateGroupHistory(groups, location, mask)),
    ),
  );
}
