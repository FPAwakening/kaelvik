import type { HookDebugState } from "@kaelvik/agent-runtime";
import type { ManifestFile, Permission } from "@kaelvik/extensions";
import type { ExtensionType } from "@kaelvik/protocol";

/** Actual host lifecycle events. A market hook can only deny before_tool. */
export const DEV_HOOK_EVENTS = [
  "before_tool",
  "after_tool",
  "prompt",
  "session_start",
  "pre_compact",
  "subagent_stop",
  "stop",
] as const;
export type DevHookEvent = (typeof DEV_HOOK_EVENTS)[number];

export type MarketDevFixture = {
  event: DevHookEvent;
  tool?: string;
  isError?: boolean;
};

export type DevLiveAction =
  | "state"
  | "attach"
  | "detach"
  | "continue"
  | "stop"
  | "clear"
  | "replay";
export type DevLiveState = HookDebugState & {
  scopeReady: boolean;
  ownedElsewhere?: boolean;
};

export type MarketDevAction =
  | "state"
  | "enable"
  | "disable"
  | "loadDir"
  | "loadPack"
  | "reload"
  | "save"
  | "simulate"
  | "clear";

export type MarketDevResult =
  | "valid"
  | "invalid"
  | "blocked"
  | "pass"
  | "deny"
  | "noRule"
  | "saved"
  | "unsupported";

export interface MarketDevLog {
  sequence: number;
  at: number;
  durationMs: number;
  action: MarketDevAction;
  result: MarketDevResult;
  error?: "sourceError" | "packageError" | "destinationError" | "writeError";
  target?: string;
  input?: MarketDevFixture;
}

export interface MarketDevState {
  allowed: boolean;
  enabled: boolean;
  loaded?: {
    kind: "directory" | "package";
    id: string;
    version: string;
    type: ExtensionType;
    permissions: Permission[];
    files: ManifestFile[];
    digest: string;
  };
  logs: MarketDevLog[];
}
