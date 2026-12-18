import type { AgentEvent, JsonObject } from "@kaelvik/engine";

/**
 * The stable machine-facing shape of an engine event. This is intentionally
 * not a transcript dump: model wire state, checkpoints, full message history
 * and image bytes stay inside the host.
 */
export type MachineEvent =
  | { type: "turn_start"; turn: number }
  | { type: "text_delta"; text: string }
  | { type: "thinking_delta"; text: string }
  | { type: "retry"; attempt: number; delayMs: number; reason: string }
  | {
      type: "tool_start";
      id: string;
      name: string;
      arguments: JsonObject;
      invalidArguments?: string;
    }
  | {
      type: "tool_end";
      id: string;
      name: string;
      isError: boolean;
      content: string;
      details?: JsonObject;
      imageCount?: number;
    }
  | { type: "compaction"; summarized: number; fallback: boolean }
  | {
      type: "verify";
      round: number;
      maxRounds: number;
      step: Extract<AgentEvent, { type: "verify" }>["step"];
    };

export interface MachineStart {
  type: "start";
  task: string;
  workspace: string;
  model: string;
}

export type MachineResult = {
  type: "result";
  result: string;
  reason: string;
  error?: string | undefined;
  steps: number;
  seconds: number;
  changed: string[];
  usage?: unknown;
  verification?: unknown;
};

export type MachineOutput = MachineStart | MachineEvent | MachineResult;

/** Converts an engine event to the public streaming shape, or undefined for internal markers. */
export function machineEvent(event: AgentEvent): MachineEvent | undefined {
  switch (event.type) {
    case "turn_start":
    case "text_delta":
    case "thinking_delta":
    case "retry":
    case "compaction":
    case "verify":
      return event;
    case "tool_start":
      return {
        type: "tool_start",
        id: event.call.id,
        name: event.call.name,
        arguments: event.call.arguments,
        ...(event.call.invalidArguments === undefined
          ? {}
          : { invalidArguments: event.call.invalidArguments }),
      };
    case "tool_end":
      return {
        type: "tool_end",
        id: event.call.id,
        name: event.call.name,
        isError: event.outcome.isError,
        content: event.outcome.content,
        ...(event.outcome.details === undefined ? {} : { details: event.outcome.details }),
        ...(event.outcome.images === undefined || event.outcome.images.length === 0
          ? {}
          : { imageCount: event.outcome.images.length }),
      };
    case "turn_end":
    case "run_end":
      return undefined;
  }
}
