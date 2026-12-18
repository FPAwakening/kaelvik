import type { Message } from "@kaelvik/engine";
import { CLIPPED_NOTE } from "../shared.js";

/**
 * Recently used things kept in memory, newest last, within a budget of (roughly) characters.
 * Used for conversations closed a moment ago and for the ends of conversations the pointer is on,
 * so going back to them does not wait on the store.
 */
export class Recent<T> {
  readonly #entries = new Map<string, { value: T; size: number }>();
  #used = 0;
  constructor(
    private readonly budget: number,
    private readonly most: number,
    private readonly sizeOf: (value: T) => number,
  ) {}

  /** Keeps `value`, letting the oldest go while over the budget. Too big on its own: not kept. */
  put(key: string, value: T): void {
    this.drop(key);
    const size = this.sizeOf(value);
    if (size > this.budget) return;
    this.#entries.set(key, { value, size });
    this.#used += size;
    for (const [oldest, entry] of this.#entries) {
      if (this.#used <= this.budget && this.#entries.size <= this.most) break;
      this.#entries.delete(oldest);
      this.#used -= entry.size;
    }
  }

  /** The value, if kept; it counts as just used. */
  get(key: string): T | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  /** The value, if kept, which is no longer kept. */
  take(key: string): T | undefined {
    const value = this.#entries.get(key)?.value;
    this.drop(key);
    return value;
  }

  drop(key: string): void {
    const entry = this.#entries.get(key);
    if (entry === undefined) return;
    this.#entries.delete(key);
    this.#used -= entry.size;
  }

  get used(): number {
    return this.#used;
  }

  get size(): number {
    return this.#entries.size;
  }
}

/** About how much text messages hold: what they cost to keep, without serializing them. */
export function charsOf(messages: readonly Message[]): number {
  let total = 0;
  for (const message of messages) {
    if (typeof message.content === "string") total += message.content.length;
    else
      for (const part of message.content as readonly { type: string; text?: string }[]) {
        total += part.type === "text" ? (part.text?.length ?? 0) : 200;
      }
    if (message.role === "user")
      for (const image of message.images ?? []) total += image.data.length;
    total += 100;
  }
  return total;
}

/** Tool results longer than this are cut down in what the window is given to show. */
export const CLIP = 6000;

/**
 * The messages as the window shows them: a long tool result keeps its beginning and end, with a
 * note of how much is left out; the window asks for the whole of it if the person opens it.
 * The ids of the results cut down are returned alongside.
 */
export function clipForView(messages: readonly Message[]): {
  messages: Message[];
  clipped: string[];
} {
  const clipped: string[] = [];
  const shown = messages.map((message) => {
    if (message.role !== "tool" || message.content.length <= CLIP) return message;
    clipped.push(message.toolCallId);
    const head = message.content.slice(0, CLIP - 1500);
    const tail = message.content.slice(-1000);
    const left = message.content.length - head.length - tail.length;
    return {
      ...message,
      content: `${head}${CLIPPED_NOTE(left)}${tail}`,
    };
  });
  return { messages: shown, clipped };
}
