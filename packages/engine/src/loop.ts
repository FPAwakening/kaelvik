import {
  buildView,
  type Checkpoint,
  type ContextOptions,
  compact,
  estimateTokens,
  prepareView,
} from "./context.js";
import { ModelError } from "./errors.js";
import { DEFAULT_REPEAT_LIMITS, type RepeatLimits, RepeatWatch, repeatNotice } from "./repeats.js";
import {
  type AgentEvent,
  type AssistantMessage,
  type AssistantPart,
  addUsage,
  emptyUsage,
  type Message,
  type ModelClient,
  type RunEndReason,
  type StopReason,
  type ToolCall,
  type ToolDefinition,
  type ToolGateway,
  type ToolMessage,
  type ToolOutcome,
  type Usage,
  type UserMessage,
} from "./types.js";
import type { Verifier, VerifyReport, VerifyVerdict } from "./verify.js";

const DEFAULT_MAX_TURNS = 50;
const DEFAULT_MAX_CONTINUATIONS = 3;
/** Sent when a reply was cut off by the output limit, so the model picks up where it stopped. */
export const CONTINUE_PROMPT =
  "[Your previous reply was cut off by the output length limit. Continue exactly where it stopped, without repeating what you already wrote. " +
  "If you were in the middle of a tool call, it was not run: make it again with complete arguments, and split large file contents into several smaller edits.]";
const MAX_RETRY_DELAY_MS = 30_000;

/** How a failed model request is tried again within the same turn. */
export interface RetryPolicy {
  /** Attempts after the first one. */
  maxRetries: number;
  /** Rejects if the signal aborts first. Replaceable so tests need not wait. */
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Source of jitter in [0, 1). */
  random: () => number;
}

const DEFAULT_RETRY: RetryPolicy = {
  maxRetries: 4,
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", stop);
        resolve();
      }, ms);
      signal.addEventListener("abort", stop, { once: true });
    }),
  random: Math.random,
};

export interface RunOptions {
  model: ModelClient;
  tools: ToolGateway;
  system: string;
  messages: readonly Message[];
  maxTurns?: number;
  signal?: AbortSignal;
  retry?: Partial<RetryPolicy>;
  /** Enables summarizing older messages before the model's window fills up. */
  context?: ContextOptions;
  /** Writes the summaries when older messages are compacted. Defaults to `model`. */
  summaryModel?: ModelClient;
  /**
   * Runs just before older messages are summarized, every time. The host's
   * hooks hang on this moment; a failure only skips them, never the compaction.
   */
  beforeCompaction?: (signal: AbortSignal) => Promise<void>;
  /**
   * Backup models the run moves to, in order, each time one exhausts its
   * retries. The switch is reported with a `model_fallback` event and the new
   * model gets a fresh retry budget.
   */
  fallbacks?: ModelClient[];
  /**
   * Says which calls may run at the same time as their neighbours: ones that
   * only look. Calls next to each other that all qualify run together; any
   * other call runs alone, in the order the model gave. Without it, every call runs alone.
   */
  parallel?: (call: ToolCall) => boolean;
  /** Where a previous run left the summary, so it is not recomputed. */
  checkpoint?: Checkpoint;
  /**
   * How many times in a row a reply cut off by the output limit is followed
   * by a request to continue before the run ends with reason "length".
   */
  maxContinuations?: number;
  /**
   * Checks the work when the model says it is done. A failure the verifier
   * hands back goes to the model as a message and the run carries on; the
   * verifier decides how many times.
   */
  verify?: Verifier;
  /**
   * When the same call giving the same result, with nothing changed in
   * between, is taken for going in circles: the model is warned first and the
   * run then ends with reason "stalled". `false` switches the watch off.
   */
  repeats?: Partial<RepeatLimits> | false;
  /**
   * Consulted before each turn's model request with what this run has spent
   * so far. A returned string ends the run with reason "budget" and the
   * string as its error; undefined lets the request go ahead. The gate is
   * the host's — raising it, asking the person or remembering a lifted cap
   * all happen inside the callback.
   */
  budget?: (used: Usage) => Promise<string | undefined>;
  /**
   * What the person sent while the run was at work. Asked for at the two
   * points where the transcript is whole: once a turn's tool calls are all
   * answered, and when the model stops asking for tools. Whatever comes back
   * joins the transcript there and the run carries on with it, so new
   * direction reaches the model beside the results it was waiting for —
   * without cutting off a command that is running or a reply being written.
   * Each message is handed over once; the host keeps what was never taken.
   */
  incoming?: () => Promise<readonly UserMessage[]>;
  /**
   * Re-armable interruption the host trips when the person steers a message
   * in. The operation in flight — the reply being written or the tool call
   * running — is cut short so the message reaches the model at once, and the
   * model decides whether the work continues or changes course. Without it,
   * steered messages wait for the points where the transcript is whole, and a
   * stuck operation holds them back indefinitely. The signal is re-read as
   * every operation starts, so tripping it once never interrupts twice.
   */
  interrupt?: { readonly signal: AbortSignal };
}

/**
 * The host's end of steering: `trip` cuts the operation in flight short, and
 * the next operation starts on a fresh signal. A trip that lands between two
 * operations is not remembered — it does not need to be: between operations
 * the run is at a point where the transcript is whole, so the steered message
 * is taken in at once and interrupting the next operation would only cut off
 * the answer to it.
 */
export class Steering {
  private controller = new AbortController();
  get signal(): AbortSignal {
    return this.controller.signal;
  }
  trip(): void {
    this.controller.abort();
    this.controller = new AbortController();
  }
}

/** Reads the flag past the compiler's narrowing: it flips asynchronously between operations. */
function wasTripped(steered: AbortSignal | undefined): boolean {
  return steered?.aborted === true;
}

/**
 * One signal that fires when either the run or the steering does. The run's
 * own signal is long-lived, so listeners come off it when the operation ends.
 */
function composing(
  run: AbortSignal,
  steered: AbortSignal | undefined,
): { signal: AbortSignal; done: () => void } {
  if (steered === undefined) return { signal: run, done: () => undefined };
  const controller = new AbortController();
  const forward = () => controller.abort();
  if (run.aborted || steered.aborted) {
    controller.abort();
    return { signal: controller.signal, done: () => undefined };
  }
  run.addEventListener("abort", forward, { once: true });
  steered.addEventListener("abort", forward, { once: true });
  return {
    signal: controller.signal,
    done: () => {
      run.removeEventListener("abort", forward);
      steered.removeEventListener("abort", forward);
    },
  };
}

/**
 * Drives one agent run: ask the model, execute the tool calls it returns
 * through the gateway, feed the results back, and repeat until the model
 * stops asking for tools. Always finishes with exactly one `run_end` event
 * whose transcript is valid to send to a model again.
 */
export async function* runAgent(options: RunOptions): AsyncGenerator<AgentEvent, void, void> {
  const signal = options.signal ?? new AbortController().signal;
  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
  const retry = { ...DEFAULT_RETRY, ...options.retry };
  const transcript: Message[] = [...options.messages];
  let usage = emptyUsage();
  let checkpoint = options.checkpoint;
  const maxContinuations = options.maxContinuations ?? DEFAULT_MAX_CONTINUATIONS;
  let continuations = 0;
  /** Where the tool results the next verification looks at begin. */
  let verifiedUpTo = transcript.length;
  let verifyRound = 0;
  let verification: VerifyReport | undefined;
  const repeatLimits =
    options.repeats === false ? undefined : { ...DEFAULT_REPEAT_LIMITS, ...options.repeats };
  const repeats = new RepeatWatch((call) => options.parallel?.(call) === true);
  /** The model this turn's requests go to; moves down `fallbacks` when one keeps failing. */
  let model = options.model;
  const fallbacks = [...(options.fallbacks ?? [])];

  const end = (reason: RunEndReason, error?: string): AgentEvent => ({
    type: "run_end",
    reason,
    messages: [...transcript],
    usage,
    ...(checkpoint === undefined ? {} : { checkpoint }),
    ...(error === undefined ? {} : { error }),
    ...(verification === undefined ? {} : { verification }),
  });

  /** Takes what the person sent meanwhile into the transcript; says whether anything came. */
  const takeIncoming = async (): Promise<boolean> => {
    if (options.incoming === undefined || signal.aborted) return false;
    // A host that cannot hand its messages over keeps them; the run is not ended over it.
    const added = await options.incoming().catch(() => []);
    transcript.push(...added);
    return added.length > 0;
  };

  for (let turn = 1; turn <= maxTurns; turn++) {
    if (signal.aborted) {
      yield end("aborted");
      return;
    }
    const over = await options.budget?.(usage);
    if (over !== undefined) {
      yield end("budget", over);
      return;
    }
    yield { type: "turn_start", turn };
    repeats.nextTurn();

    let catalog: readonly ToolDefinition[] = [];
    let definitions: readonly ToolDefinition[] = [];
    let visionBlocked: ReadonlySet<string> = new Set();
    let text = "";
    const calls: ToolCall[] = [];
    let finish:
      | { stopReason: StopReason; usage: Usage; content?: readonly AssistantPart[] }
      | undefined;
    let attempt = 0;
    let compactedForOverflow = false;
    let reducedForOverflow = false;
    while (finish === undefined) {
      text = "";
      calls.length = 0;
      // Captured as the operation starts: tripping swaps in a fresh signal, so
      // only the generation this attempt listens on can cut it short.
      const steered = options.interrupt?.signal;
      const operation = composing(signal, steered);
      const compactNow = async (overflow = false) => {
        if (options.context === undefined) return undefined;
        const before = checkpoint?.upTo ?? 0;
        // A provider refusal is stronger evidence than our estimate. Keeping a
        // fraction of the estimated current view forces a real change on retry.
        const sizing = overflow
          ? {
              ...options.context,
              keepTokens: Math.min(
                options.context.keepTokens ?? options.context.maxInputTokens * 0.3,
                Math.floor(estimateTokens(buildView(transcript, checkpoint)) / 2),
              ),
            }
          : options.context;
        await options.beforeCompaction?.(signal).catch(() => undefined);
        const result = await compact(
          options.summaryModel ?? model,
          transcript,
          checkpoint,
          sizing,
          signal,
          options.system,
        );
        if (result.checkpoint.upTo <= before) return undefined;
        checkpoint = result.checkpoint;
        return { summarized: checkpoint.upTo - before, fallback: result.fallback };
      };
      try {
        // Listed every turn: the set of permitted tools can change mid-run.
        catalog = await options.tools.list();
        visionBlocked = new Set(
          catalog
            .filter((definition) => definition.requiresVision === true && model.vision === false)
            .map((definition) => definition.name),
        );
        definitions = catalog.filter(
          (definition) =>
            definition.deferred !== true &&
            (definition.requiresVision !== true || model.vision !== false),
        );
        const prepared = prepareView(transcript, checkpoint, options.context, options.system);
        let view = prepared.view;
        checkpoint = prepared.checkpoint;
        if (prepared.overBudget) {
          const moved = await compactNow();
          if (moved !== undefined) {
            yield { type: "compaction", ...moved };
          }
          view = buildView(transcript, checkpoint);
        }
        const request = { system: options.system, messages: view, tools: definitions };
        for await (const event of model.stream(request, operation.signal)) {
          if (event.type === "text_delta") {
            text += event.text;
            yield { type: "text_delta", text: event.text };
          } else if (event.type === "thinking_delta") {
            yield { type: "thinking_delta", text: event.text };
          } else if (event.type === "tool_call") {
            calls.push(event.call);
          } else {
            finish = {
              stopReason: event.stopReason,
              usage: event.usage,
              ...(event.content === undefined ? {} : { content: event.content }),
            };
          }
        }
        if (finish === undefined) {
          throw new ModelError("Model stream ended without a finish event.", { retryable: true });
        }
      } catch (error) {
        finish = undefined;
        if (signal.aborted) {
          yield end("aborted");
          return;
        }
        // Steering cut the reply short: what streamed is committed below, and
        // the person's message decides what happens next — never retried away.
        // Read through a function: the flag flips asynchronously, where the
        // compiler's narrowing cannot see it.
        if (wasTripped(steered)) break;
        if (
          error instanceof ModelError &&
          error.contextLength &&
          options.context !== undefined &&
          !compactedForOverflow
        ) {
          if (!reducedForOverflow) {
            reducedForOverflow = true;
            const retryView = prepareView(
              transcript,
              checkpoint,
              options.context,
              options.system,
              true,
            );
            if (retryView.checkpoint !== checkpoint) {
              checkpoint = retryView.checkpoint;
              continue;
            }
          }
          compactedForOverflow = true;
          try {
            const moved = await compactNow(true);
            if (moved !== undefined) {
              yield { type: "compaction", ...moved };
            } else {
              yield end("error", describe(error));
              return;
            }
          } catch (compactionError) {
            if (signal.aborted) {
              yield end("aborted");
            } else {
              yield end("error", describe(compactionError));
            }
            return;
          }
          continue;
        }
        if (!(error instanceof ModelError && error.retryable) || attempt >= retry.maxRetries) {
          // Retries exhausted: a configured backup model takes over with a
          // fresh retry budget instead of ending the run.
          const next = fallbacks.shift();
          if (next !== undefined && error instanceof ModelError && error.retryable) {
            model = next;
            attempt = 0;
            compactedForOverflow = false;
            reducedForOverflow = false;
            yield { type: "model_fallback", model: next.name ?? "backup" };
            continue;
          }
          yield end("error", describe(error));
          return;
        }
        // The server's own advice wins; otherwise back off exponentially with a little jitter.
        const backoff = 1000 * 2 ** attempt * (1 + retry.random() * 0.25);
        const delayMs = Math.min(MAX_RETRY_DELAY_MS, Math.round(error.retryAfterMs ?? backoff));
        yield { type: "retry", attempt: attempt + 1, delayMs, reason: describe(error) };
        try {
          await retry.sleep(delayMs, operation.signal);
        } catch {
          if (!signal.aborted && wasTripped(steered)) break;
          yield end("aborted");
          return;
        }
        attempt++;
      } finally {
        operation.done();
      }
    }

    if (finish === undefined) {
      // Steering cut the turn short. What streamed stays as the reply it was,
      // so the person and the model see the same words; calls it never ran
      // are answered rather than executed, keeping the transcript valid, and
      // the model re-issues whatever it still wants after reading the person.
      const parts: AssistantPart[] = [
        ...(text === "" ? [] : [{ type: "text" as const, text }]),
        ...calls.map((call) => ({ type: "tool_call" as const, ...call })),
      ];
      if (parts.length > 0) {
        const partial: AssistantMessage = {
          role: "assistant",
          content: parts,
          stopReason: "end",
          usage: emptyUsage(),
        };
        transcript.push(partial);
        yield { type: "assistant_message", message: partial };
        for (const call of calls) {
          transcript.push(
            toolMessage(call, failure("Interrupted before execution: the person steered the run.")),
          );
        }
      }
      yield { type: "interrupted" };
      await takeIncoming();
      yield {
        type: "turn_end",
        messages: [...transcript],
        ...(checkpoint === undefined ? {} : { checkpoint }),
      };
      continue;
    }

    usage = addUsage(usage, finish.usage);
    // Calls cut off by the output limit may be incomplete, so they are dropped
    // rather than executed.
    const truncated = finish.stopReason === "length";
    const runnable = truncated ? [] : calls;
    const content: AssistantPart[] =
      finish.content === undefined
        ? [
            ...(text === "" ? [] : [{ type: "text" as const, text }]),
            ...runnable.map((call) => ({ type: "tool_call" as const, ...call })),
          ]
        : finish.content
            .filter((part) => !truncated || part.type !== "tool_call")
            .map((part) => ({ ...part }));
    const message: AssistantMessage = {
      role: "assistant",
      content,
      stopReason: finish.stopReason,
      usage: finish.usage,
    };
    transcript.push(message);
    yield { type: "assistant_message", message };

    if (truncated) {
      // The transcript stays valid either way: the cut-off reply carries no
      // calls. Ask for the rest a few times before handing it to the person.
      if (continuations >= maxContinuations || signal.aborted) {
        yield end("length");
        return;
      }
      continuations++;
      transcript.push({ role: "user", content: CONTINUE_PROMPT, continuation: true });
      yield {
        type: "turn_end",
        messages: [...transcript],
        ...(checkpoint === undefined ? {} : { checkpoint }),
      };
      continue;
    }
    continuations = 0;
    if (runnable.length === 0) {
      // The person said something while this reply was being written: it is
      // answered before the work is checked or called done.
      if (await takeIncoming()) {
        yield {
          type: "turn_end",
          messages: [...transcript],
          ...(checkpoint === undefined ? {} : { checkpoint }),
        };
        continue;
      }
      if (options.verify !== undefined && !signal.aborted) {
        const verifier = options.verify;
        const round = verifyRound + 1;
        const results = transcript
          .slice(verifiedUpTo)
          .filter((item): item is ToolMessage => item.role === "tool");
        verifiedUpTo = transcript.length;
        const checks = verifier.check({ round, results, signal });
        let verdict: VerifyVerdict;
        try {
          for (;;) {
            const step = await checks.next();
            if (step.done === true) {
              verdict = step.value;
              break;
            }
            yield { type: "verify", round, maxRounds: verifier.maxRounds, step: step.value };
          }
        } catch (error) {
          verdict = {
            status: "checked",
            report: {
              status: "blocked",
              round,
              maxRounds: verifier.maxRounds,
              commands: [],
              final: true,
              note: describe(error),
            },
          };
        }
        if (signal.aborted) {
          yield end("aborted");
          return;
        }
        if (verdict.status === "checked") {
          verifyRound = round;
          verification = verdict.report;
          yield {
            type: "verify",
            round,
            maxRounds: verifier.maxRounds,
            step: { phase: "end", report: verdict.report },
          };
          if (!verdict.report.final && verdict.feedback !== undefined) {
            transcript.push({
              role: "user",
              content: verdict.feedback,
              continuation: true,
              verification: verdict.report,
            });
            yield {
              type: "turn_end",
              messages: [...transcript],
              ...(checkpoint === undefined ? {} : { checkpoint }),
            };
            continue;
          }
          // Kept with the reply it judged, so a reopened conversation shows it.
          transcript[transcript.length - 1] = { ...message, verification: verdict.report };
        }
      }
      yield end("completed");
      return;
    }

    const known = new Set(
      catalog
        .filter((definition) => !visionBlocked.has(definition.name))
        .map((definition) => definition.name),
    );
    // Neighbouring calls that may run together form one batch; every other call is a batch of one.
    const batches: ToolCall[][] = [];
    for (const call of runnable) {
      const together = options.parallel?.(call) === true && call.invalidArguments === undefined;
      const last = batches.at(-1);
      if (together && last?.every((other) => options.parallel?.(other) === true)) {
        last.push(call);
      } else {
        batches.push([call]);
      }
    }
    for (const [index, batch] of batches.entries()) {
      if (signal.aborted) {
        // Every tool call needs a result for the transcript to stay valid.
        for (const skipped of batches.slice(index).flat()) {
          transcript.push(toolMessage(skipped, failure("Cancelled before execution.")));
        }
        yield end("aborted");
        return;
      }
      for (const call of batch) yield { type: "tool_start", call };
      // Results are reported as each one arrives, and recorded in the order the model asked.
      const steeredBatch = options.interrupt?.signal;
      const operation = composing(signal, steeredBatch);
      const outcomes = new Map<ToolCall, ToolOutcome>();
      const pending = new Map(
        batch.map((call) => [
          call,
          execute(options.tools, known, visionBlocked, call, operation.signal).then((outcome) => ({
            call,
            outcome,
          })),
        ]),
      );
      while (pending.size > 0) {
        const { call, outcome } = await Promise.race(pending.values());
        pending.delete(call);
        outcomes.set(call, outcome);
        yield { type: "tool_end", call, outcome };
      }
      operation.done();
      let stalled = false;
      for (const call of batch) {
        const outcome = outcomes.get(call) ?? failure("No result.");
        const count = repeatLimits === undefined ? 0 : repeats.record(call, outcome);
        if (repeatLimits === undefined || count < repeatLimits.warnAt) {
          transcript.push(toolMessage(call, outcome));
          continue;
        }
        stalled ||= count >= repeatLimits.stopAt;
        transcript.push(
          toolMessage(call, {
            ...outcome,
            content: outcome.content + repeatNotice(count, repeatLimits),
          }),
        );
      }
      if (stalled) {
        for (const skipped of batches.slice(index + 1).flat()) {
          transcript.push(
            toolMessage(skipped, failure("Not run: the run stopped for repeating itself.")),
          );
        }
        yield end("stalled");
        return;
      }
      if (wasTripped(steeredBatch)) {
        // The batch was cut short for steering: what was still waiting is
        // answered rather than executed, and the person's message below
        // decides what happens next.
        for (const skipped of batches.slice(index + 1).flat()) {
          transcript.push(
            toolMessage(
              skipped,
              failure("Interrupted before execution: the person steered the run."),
            ),
          );
        }
        yield { type: "interrupted" };
        break;
      }
    }
    // Every call is answered: what the person sent meanwhile goes in after the results.
    await takeIncoming();
    yield {
      type: "turn_end",
      messages: [...transcript],
      ...(checkpoint === undefined ? {} : { checkpoint }),
    };
  }

  yield end("max_turns");
}

async function execute(
  tools: ToolGateway,
  known: ReadonlySet<string>,
  visionBlocked: ReadonlySet<string>,
  call: ToolCall,
  signal: AbortSignal,
): Promise<ToolOutcome> {
  if (call.invalidArguments !== undefined) {
    return failure(`Arguments for "${call.name}" were not a valid JSON object.`);
  }
  if (visionBlocked.has(call.name)) {
    return failure(`${call.name} produces images, which this model cannot read.`);
  }
  if (!known.has(call.name)) {
    return failure(`Unknown tool "${call.name}".`);
  }
  try {
    return await tools.invoke(call, signal);
  } catch (error) {
    return failure(describe(error));
  }
}

function toolMessage(call: ToolCall, outcome: ToolOutcome): ToolMessage {
  return {
    role: "tool",
    toolCallId: call.id,
    toolName: call.name,
    content: outcome.content,
    ...(outcome.images === undefined || outcome.images.length === 0
      ? {}
      : { images: outcome.images }),
    isError: outcome.isError,
    ...(outcome.details === undefined ? {} : { details: outcome.details }),
  };
}

function failure(content: string): ToolOutcome {
  return { content, isError: true };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
