import type { HoronRulesSnapshot, HoronSyncOutput } from "@kaelvik/agent-runtime";
import type { Attachment } from "./shared.js";

export type HoronSyncAction =
  | "state"
  | "pick"
  | "authorize"
  | "refresh"
  | "disconnect"
  | "reference";
export type HoronSyncData =
  | { kind: "output"; output: HoronSyncOutput }
  | { kind: "rules"; snapshot: HoronRulesSnapshot };
export type HoronSyncView = { guardStale?: boolean } & (
  | { status: "idle" | "denied" | "invalid" | "stale"; guard: boolean }
  | {
      status: "preview" | "active";
      guard: boolean;
      token: string;
      source: string;
      updatedAt: number;
      data: HoronSyncData;
    }
);
export interface HoronSyncReply {
  state: HoronSyncView;
  attachment?: Attachment;
}
