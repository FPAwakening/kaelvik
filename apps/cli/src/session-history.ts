import { randomUUID } from "node:crypto";
import type { CoreGateway } from "@kaelvik/agent-runtime";
import type { Checkpoint, Message } from "@kaelvik/engine";

export interface CliConversation {
  id: string;
  stored: number;
  revision: number;
  writes: Promise<void>;
  parent?: string;
  fork?: number;
  pending?: Parameters<CoreGateway["appendSession"]>;
  clearTitle?: string;
}

/** Only the head of the write queue can advance the confirmed offset. */
export async function writeHistory(
  current: CliConversation,
  core: Pick<CoreGateway, "appendSession">,
  messages: readonly Message[],
  title: string,
  checkpoint: Checkpoint | undefined,
  clear: boolean,
): Promise<void> {
  const send = async () => {
    const batch = current.pending;
    if (batch === undefined) return;
    const receipt = await core.appendSession(...batch);
    if (receipt.count !== batch[2] + batch[3].length)
      throw new Error("Unexpected conversation offset");
    current.stored = receipt.count;
    current.revision = receipt.revision;
    delete current.pending;
  };

  // A clear cannot be inferred from a later snapshot, even if it has the same length.
  if (clear) current.clearTitle = title;
  await send();
  const lineage =
    current.parent !== undefined && current.fork !== undefined
      ? { parent: current.parent, fork: current.fork }
      : undefined;
  if (current.clearTitle !== undefined) {
    current.pending = [
      current.id,
      current.clearTitle,
      0,
      [],
      undefined,
      lineage,
      {
        writeId: randomUUID(),
        expectedRevision: current.revision,
        ...(current.stored > 0 ? { truncateFrom: current.stored } : {}),
      },
    ];
    delete current.clearTitle;
    await send().catch(send);
  }
  if (clear) return;
  if (current.stored > messages.length) throw new Error("Unexpected shorter transcript");
  // A lost acknowledgement must replay the exact batch, not a newly computed suffix.
  current.pending = [
    current.id,
    title,
    current.stored,
    structuredClone(messages.slice(current.stored)),
    structuredClone(checkpoint),
    lineage,
    { writeId: randomUUID(), expectedRevision: current.revision },
  ];
  await send().catch(send);
}
