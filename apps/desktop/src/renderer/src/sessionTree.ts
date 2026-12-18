import type { SessionSummary } from "../../shared.js";

export interface SessionTreeRow {
  session: SessionSummary;
  depth: number;
  /** Its parent is deleted, archived, or part of a cycle, so it is shown as a root. */
  detached: boolean;
}

/**
 * Every visible conversation as a forest. Children follow their parent even
 * when their own timestamps would put them far apart in the chronological
 * list; malformed or cyclic lineage degrades to detached roots rather than
 * hiding a conversation or looping forever.
 */
export function sessionTree(
  sessions: readonly SessionSummary[],
  showArchived: boolean,
): { rows: SessionTreeRow[]; archived: number } {
  let archived = 0;
  const visible: SessionSummary[] = [];
  for (const session of sessions) {
    if (session.archived === true) archived += 1;
    else visible.push(session);
  }
  if (!showArchived) {
    // Archived parents do not take their children with them.
  } else {
    visible.push(...sessions.filter((session) => session.archived === true));
  }

  const byId = new Map(visible.map((session) => [session.id, session]));
  // Malformed lineage can make a cycle. Break the whole cycle open: every
  // member becomes a detached root instead of one arbitrarily looking valid.
  const cyclic = new Set<string>();
  for (const session of visible) {
    const chain = new Map<string, number>();
    let current: SessionSummary | undefined = session;
    while (current !== undefined) {
      const seen = chain.get(current.id);
      if (seen !== undefined) {
        for (const id of [...chain.keys()].slice(seen)) cyclic.add(id);
        break;
      }
      chain.set(current.id, chain.size);
      const parent: string | undefined = current.parent;
      current = parent === undefined ? undefined : byId.get(parent);
    }
  }
  const children = new Map<string, SessionSummary[]>();
  const roots: SessionSummary[] = [];
  const detached = new Set<string>();
  for (const session of visible) {
    const parent =
      session.parent === undefined || cyclic.has(session.id) ? undefined : byId.get(session.parent);
    if (parent === undefined || parent.id === session.id) {
      roots.push(session);
      if (session.parent !== undefined) detached.add(session.id);
    } else {
      const list = children.get(parent.id) ?? [];
      list.push(session);
      children.set(parent.id, list);
    }
  }

  const latest = new Map<string, number>();
  const measuring = new Set<string>();
  const latestAt = (session: SessionSummary): number => {
    const known = latest.get(session.id);
    if (known !== undefined) return known;
    if (measuring.has(session.id)) return session.updatedAt;
    measuring.add(session.id);
    let newest = session.updatedAt;
    for (const child of children.get(session.id) ?? []) {
      newest = Math.max(newest, latestAt(child));
    }
    measuring.delete(session.id);
    latest.set(session.id, newest);
    return newest;
  };
  const byNewestBranch = (a: SessionSummary, b: SessionSummary) => latestAt(b) - latestAt(a);
  for (const list of children.values()) list.sort(byNewestBranch);
  roots.sort(byNewestBranch);

  const rows: SessionTreeRow[] = [];
  const emitted = new Set<string>();
  const emitting = new Set<string>();
  const emit = (session: SessionSummary, depth: number): void => {
    if (emitted.has(session.id) || emitting.has(session.id)) return;
    emitting.add(session.id);
    emitted.add(session.id);
    rows.push({ session, depth, detached: detached.has(session.id) });
    for (const child of children.get(session.id) ?? []) emit(child, depth + 1);
    emitting.delete(session.id);
  };
  for (const root of roots) emit(root, 0);

  // A lineage cycle has no root; show its members rather than losing them.
  const rest = visible.filter((session) => !emitted.has(session.id)).sort(byNewestBranch);
  for (const session of rest) {
    detached.add(session.id);
    emit(session, 0);
  }
  return { rows, archived };
}
