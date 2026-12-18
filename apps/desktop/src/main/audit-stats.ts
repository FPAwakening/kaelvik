import { open } from "node:fs/promises";

export interface Decisions {
  allowed: number;
  asked: number;
  denied: number;
}

/**
 * Counts today's authorization decisions from the audit log. The log only
 * grows, so each call reads just the bytes added since the last one instead
 * of the whole file.
 */
export class AuditStats {
  readonly #path: string;
  #offset = 0;
  #partial = "";
  #day = 0;
  #counts: Decisions = { allowed: 0, asked: 0, denied: 0 };

  constructor(path: string) {
    this.#path = path;
  }

  async today(): Promise<Decisions> {
    const startOfDay = new Date().setHours(0, 0, 0, 0);
    if (startOfDay !== this.#day) {
      // A new day: start counting again from the top of the file.
      this.#day = startOfDay;
      this.#offset = 0;
      this.#partial = "";
      this.#counts = { allowed: 0, asked: 0, denied: 0 };
    }
    let file: Awaited<ReturnType<typeof open>>;
    try {
      file = await open(this.#path, "r");
    } catch {
      return { ...this.#counts };
    }
    try {
      const { size } = await file.stat();
      if (size > this.#offset) {
        const buffer = Buffer.alloc(size - this.#offset);
        await file.read(buffer, 0, buffer.length, this.#offset);
        this.#offset = size;
        const lines = (this.#partial + buffer.toString("utf8")).split("\n");
        // The last piece is an unfinished line while the core is still writing it.
        this.#partial = lines.pop() ?? "";
        for (const line of lines) this.#count(line, startOfDay);
      }
    } finally {
      await file.close();
    }
    return { ...this.#counts };
  }

  #count(line: string, startOfDay: number): void {
    let entry: { ts?: number; decision?: string };
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof entry.ts !== "number" || entry.ts < startOfDay) return;
    if (entry.decision === "allowed" || entry.decision === "approved") this.#counts.allowed++;
    else if (entry.decision === "asked") this.#counts.asked++;
    else this.#counts.denied++;
  }
}
