import {
  type JsonObject,
  type ModelClient,
  runAgent,
  type ToolCall,
  type ToolDefinition,
  type ToolGateway,
  type ToolOutcome,
  type Verifier,
  type VerifyReport,
} from "@kaelvik/engine";
import { type HostLimits, limited } from "./limits.js";
import { systemPrompt } from "./prompt.js";
import type { AgentSpec } from "./skills.js";
import { rt } from "./text.js";

/** The tools a subagent gets: the ones that only look. */
export const READING = [
  "file_read",
  "file_list",
  "file_search",
  "file_find",
  "symbol_search",
  "repo_outline",
  "codebase_search",
  "kb_search",
];
const MAX_TURNS = 40;

export const EXPLORE_TOOL: ToolDefinition = {
  name: "explore",
  description:
    "Hand an investigation to a separate agent that can only read and search the project, and get back its findings. Use it for questions that need many files read: where something is implemented, how a feature works end to end, what calls what. It starts with no knowledge of this conversation, so the task must say everything it needs: what to find, where to start, and what to report (ask for file paths and line numbers). Its reading does not use up this conversation's context. Do not use it for a file you could just read.",
  parameters: {
    type: "object",
    properties: {
      task: {
        type: "string",
        description:
          "The whole assignment, self-contained, including what the answer should contain.",
      },
    },
    required: ["task"],
  },
};

/** The `subagent` tool, offered when the project or the person defines named specialists. */
export function subagentTool(agents: readonly AgentSpec[]): ToolDefinition {
  const list = agents
    .map(
      (agent) =>
        `- ${agent.name}${agent.writable === true ? " (writable: works in its own git worktree like delegate; bring its changes in with subagent_merge)" : ""}: ${agent.description || "no description given"}`,
    )
    .join("\n");
  return {
    name: "subagent",
    description: `Hand a task to a named specialist agent defined for this project or person, and get back its report. Like explore, the task must be self-contained; the specialist sees none of this conversation. The specialists are:\n${list}`,
    parameters: {
      type: "object",
      properties: {
        agent: {
          type: "string",
          description: `One of: ${agents.map((agent) => agent.name).join(", ")}.`,
        },
        task: {
          type: "string",
          description: "The whole assignment, self-contained.",
        },
      },
      required: ["agent", "task"],
    },
  };
}

export interface SubagentOptions {
  /** Checks a named specialist's current permission, including during its own run. */
  authorizeSpecialist?: (spec: AgentSpec) => Promise<boolean>;
  onSpecialistStart?: (spec: AgentSpec) => Promise<void>;
  budget?: () => Promise<string | undefined>;
  /** The model the subagent runs on, and the name to show for it. */
  model: () => { client: ModelClient; name: string };
  platform: string;
  maxInputTokens: number;
  /** Told what the subagent is doing as it works, for the call that started it. */
  onProgress?: (callId: string, text: string) => void;
  /**
   * When given, the subagent's own calls face the same host-tool permission
   * and outside-content marking as the conversation's: content a subagent
   * reads outside flows back into the conversation it serves, so the window
   * belongs there. Without it only the core's own tools are checked, by the
   * core itself.
   */
  limits?: HostLimits;
  /** Runs when the subagent's work ends, with its task and what it came back with. */
  onStop?: (detail: { task: string; result: string; isError: boolean }) => void | Promise<void>;
}

/**
 * Runs a subagent over a gateway restricted to `names`, with `role` as the
 * specialist part of its standing instructions, and resolves to its report.
 */
export async function work(
  gateway: ToolGateway,
  names: readonly string[],
  role: string,
  task: string,
  call: ToolCall,
  signal: AbortSignal,
  options: SubagentOptions,
  /** Checks the subagent's own work when it says it is done; failures go back to it, within the verifier's rounds. */
  extra: { verify?: Verifier; authorize?: () => Promise<boolean> } = {},
): Promise<ToolOutcome> {
  const narrowed: ToolGateway = {
    async list() {
      if (extra.authorize && !(await extra.authorize())) return [];
      return (await gateway.list()).filter((tool) => names.includes(tool.name));
    },
    async invoke(inner, innerSignal) {
      if (extra.authorize && !(await extra.authorize())) {
        return { content: "This specialist is no longer available.", isError: true };
      }
      if (!names.includes(inner.name)) {
        return { content: `${inner.name} is not available to a subagent.`, isError: true };
      }
      return gateway.invoke(inner, innerSignal);
    },
  };
  // The same limits the conversation's own calls face, so outside content a
  // subagent reads degrades the conversation it flows back into, and a step's
  // host-tool permissions hold inside it too.
  const scoped = options.limits === undefined ? narrowed : limited(narrowed, options.limits);
  const { client, name } = options.model();
  const activeClient: ModelClient = extra.authorize
    ? {
        ...(client.vision === undefined ? {} : { vision: client.vision }),
        ...(client.name === undefined ? {} : { name: client.name }),
        async *stream(request, signal) {
          if (!(await extra.authorize?.()))
            throw new Error("This specialist is no longer available.");
          yield* client.stream(request, signal);
        },
      }
    : client;
  const system = `${systemPrompt({
    platform: options.platform,
    tools: (await scoped.list()).map((tool) => tool.name),
  })}\n\n# Your role\n${role}`;
  let answer = "";
  let steps = 0;
  let usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  let failure: string | undefined;
  let verification: VerifyReport | undefined;
  for await (const event of runAgent({
    model: activeClient,
    tools: scoped,
    system,
    messages: [{ role: "user", content: task }],
    maxTurns: MAX_TURNS,
    signal,
    context: { maxInputTokens: options.maxInputTokens },
    ...(options.budget === undefined ? {} : { budget: options.budget }),
    ...(extra.verify === undefined ? {} : { verify: extra.verify }),
  })) {
    if (event.type === "verify") {
      const { step } = event;
      if (step.phase === "command_start") {
        options.onProgress?.(
          call.id,
          rt("rt.sub.verify.running", { round: event.round, command: step.command }),
        );
      } else if (step.phase === "end") {
        options.onProgress?.(
          call.id,
          step.report.status === "passed"
            ? rt("rt.sub.verify.passed", { round: event.round })
            : step.report.final
              ? rt("rt.sub.verify.failed", { note: step.report.note ?? step.report.status })
              : rt("rt.sub.verify.fixing", { round: event.round, max: event.maxRounds }),
        );
      }
    }
    if (event.type === "tool_start") {
      const about = Object.values(event.call.arguments).find((value) => typeof value === "string");
      options.onProgress?.(
        call.id,
        `${event.call.name} ${typeof about === "string" ? about : ""}`.trim(),
      );
    }
    if (event.type === "tool_end") steps += 1;
    if (event.type === "run_end") {
      usage = event.usage;
      verification = event.verification;
      const last = event.messages.findLast((message) => message.role === "assistant");
      answer =
        last?.role === "assistant"
          ? last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
          : "";
      if (event.reason !== "completed") {
        failure = event.error ?? `the subagent stopped early (${event.reason})`;
      }
    }
  }
  const details = {
    subagent: {
      model: name,
      steps,
      ...(failure === undefined ? {} : { incomplete: true }),
      ...usage,
      ...(verification === undefined ? {} : { verification }),
    },
  } as unknown as JsonObject;
  if (answer.trim() === "") {
    const empty = `The subagent returned nothing: ${failure ?? "no answer"}.`;
    await options.onStop?.({ task, result: empty, isError: true });
    return {
      content: empty,
      isError: true,
      details,
    };
  }
  const content =
    failure === undefined ? answer : `${answer}\n\n[The subagent did not finish: ${failure}]`;
  await options.onStop?.({ task, result: content, isError: false });
  return {
    content,
    isError: false,
    details,
  };
}

const EXPLORE_ROLE =
  "You are a subagent doing one investigation for another agent. You can only read and search. Work until you can answer, then reply once with the findings: lead with the answer, cite every claim as path:line, quote only the lines that matter, and say plainly what you could not determine. Your reply is all the other agent will see.";

const SUBAGENT_SUFFIX =
  "Work until you can answer, then reply once with your findings: lead with the answer, cite every claim as path:line where it applies, and say plainly what you could not determine. Your reply is all the other agent will see.";

/**
 * Adds the `explore` tool — and `subagent` when named specialists are
 * defined — to a gateway. A subagent runs its own conversation over the same
 * gateway with a restricted set of tools, so every call it makes passes the
 * same checks and is audited the same way; it cannot start subagents of its
 * own. A specialist's `tools` front matter widens or narrows the set, but
 * never past what the gateway itself offers, and never to another subagent.
 */
export function withSubagent(
  gateway: ToolGateway,
  options: SubagentOptions,
  agents: readonly AgentSpec[] = [],
  host?: (inner: ToolGateway) => ToolGateway,
): ToolGateway {
  // The gateway a subagent's own conversation runs over: the chain it was
  // given, dressed by the host when it offers one — the desktop and the CLI
  // wrap it in their hooks so the person's before_tool hooks see a subagent's
  // calls the way they see the conversation's own. Deferred-tool activation
  // and delegation stay out of it: the first is a prompt-size concern of the
  // main conversation, the second a recursion the reading set already excludes.
  const within = () => (host === undefined ? gateway : host(gateway));
  const delegated = agents.map((agent) => agent.name);
  const named = agents.length > 0 ? subagentTool(agents) : undefined;
  return {
    async list(): Promise<readonly ToolDefinition[]> {
      const tools = await gateway.list();
      // Offered only where there is something to explore with.
      if (!tools.some((tool) => tool.name === "file_search")) return tools;
      return named === undefined ? [...tools, EXPLORE_TOOL] : [...tools, EXPLORE_TOOL, named];
    },
    async invoke(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
      if (call.name === EXPLORE_TOOL.name) {
        const task = typeof call.arguments.task === "string" ? call.arguments.task.trim() : "";
        if (task === "") return { content: "explore needs a task.", isError: true };
        return work(within(), READING, EXPLORE_ROLE, task, call, signal, options);
      }
      if (call.name === "subagent" && named !== undefined) {
        const spec = agents.find((agent) => agent.name === call.arguments.agent);
        if (spec === undefined) {
          return {
            content: `There is no specialist named "${String(call.arguments.agent)}". Available: ${delegated.join(", ")}.`,
            isError: true,
          };
        }
        // A writable specialist works only in a worktree of its own, which `withDelegate` provides;
        // reaching here means writable subagents are off, and it never writes to the workspace directly.
        if (spec.writable === true) {
          return {
            content: `The specialist "${spec.name}" works in a git worktree of its own, and writable subagents are switched off here (or the project is not a git repository). Do the work yourself, or ask the person to turn writable subagents on.`,
            isError: true,
          };
        }
        const task = typeof call.arguments.task === "string" ? call.arguments.task.trim() : "";
        if (task === "") return { content: "subagent needs a task.", isError: true };
        // "all tools" still means none that delegate or recurse.
        const allowed = (spec.tools ?? READING).filter(
          (name) => name !== EXPLORE_TOOL.name && name !== "subagent",
        );
        const everything = (await gateway.list()).map((tool) => tool.name);
        const names =
          spec.tools?.includes("*") === true
            ? everything.filter((name) => name !== EXPLORE_TOOL.name && name !== "subagent")
            : allowed.filter((name) => everything.includes(name));
        const role = `${spec.body}\n\n${SUBAGENT_SUFFIX}`.trim();
        const authorize = options.authorizeSpecialist
          ? () => options.authorizeSpecialist?.(spec) ?? Promise.resolve(false)
          : undefined;
        if (authorize && !(await authorize())) {
          return { content: "This specialist is no longer available.", isError: true };
        }
        await options.onSpecialistStart?.(spec);
        return work(
          within(),
          names,
          role,
          task,
          call,
          signal,
          options,
          authorize === undefined ? {} : { authorize },
        );
      }
      return gateway.invoke(call, signal);
    },
  };
}
