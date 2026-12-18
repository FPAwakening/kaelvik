import type { Message } from "./types.js";

/**
 * The transcript keeps pictures so a later vision-capable model and the person
 * can still see them. A model explicitly declared unable to see gets a clear
 * textual placeholder instead of bytes it would reject or ignore.
 */
export function messagesForVision(
  messages: readonly Message[],
  vision: boolean | undefined,
): readonly Message[] {
  if (vision !== false) return messages;
  return messages.map((message) => {
    if (
      (message.role !== "user" && message.role !== "tool") ||
      message.images === undefined ||
      message.images.length === 0
    ) {
      return message;
    }
    const count = message.images.length;
    const note = `[${count} image${count === 1 ? "" : "s"} omitted: this model cannot see images.]`;
    const copy = {
      ...message,
      content: message.content === "" ? note : `${message.content}\n${note}`,
    };
    delete copy.images;
    return copy;
  });
}
