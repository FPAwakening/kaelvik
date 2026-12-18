import type {
  ModelClient,
  ModelEvent,
  ModelRequest,
  ToolCall,
  ToolDefinition,
  ToolGateway,
  ToolOutcome,
  Usage,
} from "../types.js";

export const USAGE: Usage = { inputTokens: 10, outputTokens: 5, cachedInputTokens: 2 };

/** One scripted model turn: the events to emit, or an error to throw mid-stream. */
export type ScriptedTurn = readonly (ModelEvent | Error)[];

export function text(value: string): ScriptedTurn {
  return [
    { type: "text_delta", text: value },
    { type: "finish", stopReason: "end", usage: USAGE },
  ];
}

export function toolCalls(...calls: ToolCall[]): ScriptedTurn {
  return [
    ...calls.map((call) => ({ type: "tool_call" as const, call })),
    { type: "finish", stopReason: "tool_calls", usage: USAGE },
  ];
}

export class ScriptedModel implements ModelClient {
  vision?: boolean;
  name?: string;
  readonly requests: ModelRequest[] = [];
  readonly #turns: ScriptedTurn[];

  constructor(turns: readonly ScriptedTurn[]) {
    this.#turns = [...turns];
  }

  async *stream(request: ModelRequest): AsyncGenerator<ModelEvent> {
    this.requests.push(request);
    const turn = this.#turns.shift();
    if (turn === undefined) {
      throw new Error("ScriptedModel ran out of turns.");
    }
    for (const event of turn) {
      if (event instanceof Error) {
        throw event;
      }
      yield event;
    }
  }
}

export class RecordingGateway implements ToolGateway {
  readonly invoked: ToolCall[] = [];
  readonly #definitions: readonly ToolDefinition[];
  readonly #handler: (call: ToolCall, signal: AbortSignal) => Promise<ToolOutcome> | ToolOutcome;

  constructor(
    names: readonly string[],
    handler: (call: ToolCall, signal: AbortSignal) => Promise<ToolOutcome> | ToolOutcome = () => ({
      content: "ok",
      isError: false,
    }),
  ) {
    this.#definitions = names.map((name) => ({
      name,
      description: `${name} tool`,
      parameters: { type: "object" },
    }));
    this.#handler = handler;
  }

  async list(): Promise<readonly ToolDefinition[]> {
    return this.#definitions;
  }

  async invoke(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
    this.invoked.push(call);
    return this.#handler(call, signal);
  }
}
