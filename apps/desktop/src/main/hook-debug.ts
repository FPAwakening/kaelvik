import { HookDebugRegistry } from "@kaelvik/agent-runtime";

/** One host registry; a scope is always taken from a verified conversation, not renderer input. */
export const hookDebug = new HookDebugRegistry();
