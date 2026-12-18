import { join } from "node:path";
import { app } from "electron";

// Both kept outside any workspace so the agent cannot read or alter them.
/** The append-only audit log every security core writes to. */
export function auditLog(): string {
  return join(app.getPath("userData"), "audit.jsonl");
}

/** Artwork the person imported for the hero card. */
export function artDir(): string {
  return join(app.getPath("userData"), "art");
}
