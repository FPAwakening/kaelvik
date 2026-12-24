import { randomUUID } from "node:crypto";
import {
  type AgentEvent,
  type AssistantMessage,
  emptyUsage,
  type Message,
  type ToolGateway,
  type ToolOutcome,
} from "@kaelvik/engine";
import { redactOutbound } from "@kaelvik/protocol";
import type { MeetingTask } from "../meetings.js";
import { t } from "./i18n.js";

export interface MeetingTurn {
  modelId?: string;
  group?: boolean;
  tokenLimit?: number;
  mode: Exclude<MeetingTask["mode"], "save">;
  taskId: string;
  end?: Extract<AgentEvent, { type: "run_end" }>;
}

export function hasMeetingPlan(messages: readonly Message[]): boolean {
  const source = messages.findLast((item) => item.role === "user" && !item.continuation);
  return source !== undefined && "meetingPlan" in source && source.meetingPlan === true;
}

export async function* runMeetingChild(
  mode: "read" | "write",
  task: string,
  messages: readonly Message[],
  tools: ToolGateway,
  signal: AbortSignal,
  mask: (text: string) => string = (text) => redactOutbound(text).text,
): AsyncGenerator<AgentEvent> {
  const usage = emptyUsage();
  const name = mode === "read" ? "explore" : "delegate";
  if (!(await tools.list()).some((tool) => tool.name === name)) {
    yield {
      type: "run_end",
      reason: "error",
      messages,
      usage,
      error: t("meeting.run.denied"),
    };
    return;
  }
  if (signal.aborted) {
    yield { type: "run_end", reason: "aborted", messages, usage };
    return;
  }
  const call = {
    id: randomUUID(),
    name,
    arguments: { task, ...(mode === "write" ? { title: t("meeting.run.writer") } : {}) },
  };
  const request: AssistantMessage = {
    role: "assistant",
    content: [{ type: "tool_call", ...call, arguments: { ...call.arguments, task: mask(task) } }],
    stopReason: "tool_calls",
    usage,
  };
  yield { type: "turn_start", turn: 1 };
  yield { type: "assistant_message", message: request };
  yield { type: "tool_start", call };
  let outcome: ToolOutcome;
  try {
    outcome = await tools.invoke(call, signal);
  } catch (error) {
    outcome = { content: error instanceof Error ? error.message : String(error), isError: true };
  }
  const detail = outcome.details?.subagent;
  if (
    detail &&
    typeof detail === "object" &&
    !Array.isArray(detail) &&
    detail.incomplete === true
  ) {
    outcome = { ...outcome, isError: true };
  }
  yield { type: "tool_end", call, outcome };
  const transcript: Message[] = [
    ...messages,
    request,
    { role: "tool", toolCallId: call.id, toolName: name, ...outcome },
  ];
  if (!outcome.isError && !signal.aborted) {
    const reply: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: mask(outcome.content) }],
      stopReason: "end",
      usage,
    };
    transcript.push(reply);
    yield { type: "assistant_message", message: reply };
  }
  yield {
    type: "run_end",
    reason: signal.aborted ? "aborted" : outcome.isError ? "error" : "completed",
    ...(outcome.isError ? { error: outcome.content } : {}),
    messages: transcript,
    usage,
  };
}
