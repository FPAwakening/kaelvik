import type { ToolCall, ToolDefinition, ToolGateway, ToolOutcome } from "@kaelvik/engine";

export interface Todo {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

const STATUSES: readonly Todo["status"][] = ["pending", "in_progress", "completed"];
const MARKS = { pending: "[ ]", in_progress: "[~]", completed: "[x]" } as const;

export const TODO_TOOL: ToolDefinition = {
  name: "todo_write",
  description:
    "Keep a task list for work with three or more steps. Call it with the whole list every time: first when you have a plan, then whenever a step starts or finishes. Exactly one item should be in_progress while you work. Mark an item completed only when it is really done and verified. Do not use it for a single simple step.",
  parameters: {
    type: "object",
    properties: {
      todos: {
        type: "array",
        items: {
          type: "object",
          properties: {
            content: { type: "string", description: "What is to be done, in a few words." },
            status: { type: "string", enum: ["pending", "in_progress", "completed"] },
          },
          required: ["content", "status"],
        },
      },
    },
    required: ["todos"],
  },
};

/** Reads a task list from tool arguments, or says what is wrong with it. */
export function parseTodos(value: unknown): Todo[] | string {
  if (!Array.isArray(value)) return "todos must be a list";
  if (value.length > 50) return "at most 50 items; group the smaller steps";
  const todos: Todo[] = [];
  for (const item of value) {
    const { content, status } = (item ?? {}) as { content?: unknown; status?: unknown };
    if (typeof content !== "string" || content.trim() === "") return "every item needs content";
    if (!STATUSES.includes(status as Todo["status"])) {
      return `status must be one of ${STATUSES.join(", ")}`;
    }
    todos.push({ content: content.trim().slice(0, 300), status: status as Todo["status"] });
  }
  return todos;
}

/**
 * Adds the task-list tool to a gateway. The list touches nothing outside the
 * conversation, so it is answered here; every other call goes on to the
 * gateway unchanged.
 */
export function withTodos(gateway: ToolGateway): ToolGateway {
  return {
    async list(): Promise<readonly ToolDefinition[]> {
      return [...(await gateway.list()), TODO_TOOL];
    },
    async invoke(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
      if (call.name !== TODO_TOOL.name) return gateway.invoke(call, signal);
      const todos = parseTodos(call.arguments.todos);
      if (typeof todos === "string") return { content: todos, isError: true };
      const active = todos.filter((todo) => todo.status === "in_progress").length;
      const left = todos.filter((todo) => todo.status !== "completed").length;
      const lines = todos.map((todo) => `${MARKS[todo.status]} ${todo.content}`).join("\n");
      // Said back to the model so the list stays in front of it as the conversation grows.
      const note =
        left === 0
          ? "All items are completed."
          : active === 1
            ? `${left} item(s) left.`
            : `${left} item(s) left. Exactly one item should be in_progress while you work; there are ${active}.`;
      return {
        content: `${lines}\n${note}`,
        isError: false,
        details: { todos: todos.map((todo) => ({ ...todo })) },
      };
    },
  };
}
