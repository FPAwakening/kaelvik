import { randomUUID } from "node:crypto";
import type { CoreGateway, StoredPage } from "@kaelvik/agent-runtime";
import type { Message } from "@kaelvik/engine";
import type { Conversation } from "./context.js";
import type { StoredSession } from "./sessions.js";

type Loading = Pick<Conversation, "missing" | "startRest" | "full">;

export async function completeHistory(c: Loading): Promise<boolean> {
  if (c.missing === 0) return true;
  c.startRest?.();
  try {
    await c.full;
    return c.missing === 0;
  } catch {
    return false;
  }
}

export function contiguousPage(
  page: Pick<StoredPage, "start" | "total" | "messages" | "revision">,
  end = page.total,
  expected: Pick<StoredPage, "total" | "revision"> = page,
): boolean {
  return (
    Number.isSafeInteger(page.total) &&
    page.total === expected.total &&
    Number.isSafeInteger(page.revision) &&
    page.revision > 0 &&
    page.revision === expected.revision &&
    Number.isSafeInteger(page.start) &&
    page.start >= 0 &&
    end <= page.total &&
    page.start + page.messages.length === end &&
    (end === 0 || page.messages.length > 0)
  );
}

type Saving = Pick<
  Conversation,
  "missing" | "stored" | "writes" | "retryWrite" | "savedCheckpoint"
>;

/** Only the operation at the head of the queue may choose the next offset. */
export function queueHistory(
  c: Saving,
  session: StoredSession,
  messages: readonly Message[],
  append: CoreGateway["appendSession"],
  onError: (error: unknown) => void,
  withdraw = false,
): Promise<boolean> {
  const { id, title, checkpoint, parent, fork } = session;
  const lineage = parent !== undefined && fork !== undefined ? { parent, fork } : undefined;
  const save = async () => {
    if (c.missing !== 0) throw new Error("Cannot save an incomplete conversation");
    await c.retryWrite?.();
    const shorter = messages.length < c.stored;
    if (shorter && (!withdraw || messages.length !== c.stored - 1)) {
      throw new Error("Unexpected shorter transcript");
    }
    if (c.stored > 0 && c.stored === messages.length && c.savedCheckpoint === checkpoint) return;
    const from = shorter ? messages.length : c.stored;
    const added = messages.slice(from);
    const options = {
      writeId: randomUUID(),
      expectedRevision: session.revision ?? 0,
      ...(shorter ? { truncateFrom: c.stored } : {}),
    };
    const write = async () => {
      const { count, revision } = await append(
        id,
        title,
        from,
        added,
        checkpoint,
        lineage,
        options,
      );
      if (count !== messages.length) throw new Error("Unexpected conversation offset");
      session.revision = revision;
      c.stored = count;
      c.savedCheckpoint = checkpoint;
      delete c.retryWrite;
    };
    // A lost reply is indistinguishable from a failed write. Retry with
    // the original id and payload, never with a recalculated suffix.
    c.retryWrite = write;
    await write().catch(write);
  };
  const accepted = c.writes.then(save);
  c.writes = accepted.catch(onError);
  return accepted.then(
    () => true,
    () => false,
  );
}
