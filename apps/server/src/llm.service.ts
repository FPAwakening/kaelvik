import type {
  AdoptionStats,
  GatewayModel,
  ModelCost,
  ModelUsage,
  OrgModel,
  ProjectUsage,
  SessionUser,
  UsageDay,
} from "@kaelvik/protocol";
import { eq, type SQL, sql } from "drizzle-orm";
import type { Config } from "./config.js";
import type { Database } from "./database.js";
import { type ModelsService, mayUse } from "./models.service.js";
import type { PolicyService } from "./policy.service.js";
import type { ProjectsService } from "./projects.service.js";
import { modelUsage, projects, users } from "./schema.js";

/** Where one request goes: a model from the console, or the one set in the server's environment. */
export interface Target {
  /** What usage is recorded under. */
  key: string;
  name: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  contextTokens: number;
  /** Per person per day for this model; 0 for none of its own. */
  dailyTokens: number;
  /** Price per million input/output tokens, for cost reports and the desktop's meter; 0 when unset. */
  inputPrice: number;
  outputPrice: number;
  /** Price per million prompt-cache read/write tokens; 0 bills cache tokens at inputPrice. */
  cacheReadPrice?: number;
  cacheWritePrice?: number;
  /** Runs inside the organization's own network; restricted projects may use it. */
  internal: boolean;
  /** The wire protocol the endpoint speaks; absent means OpenAI chat completions. */
  protocol?: "openai" | "anthropic";
}

const DAY = 86_400_000;

/** Tokens one request consumed, as the model reported them. */
export interface Tokens {
  input: number;
  output: number;
  cached: number;
  /** Tokens written into the provider's prompt cache (Anthropic's cache_creation), when reported. */
  cachedWrite?: number;
}

/**
 * Finds the usage report in a stream of server-sent events as it passes
 * through, without holding the stream back or keeping its content.
 */
export class UsageScanner {
  readonly #decoder = new TextDecoder();
  #partial = "";
  tokens: Tokens | undefined;

  push(chunk: Uint8Array): void {
    const lines = (this.#partial + this.#decoder.decode(chunk, { stream: true })).split("\n");
    this.#partial = lines.pop() ?? "";
    for (const line of lines) {
      // Only the event carrying the totals is parsed; everything else passes untouched.
      if (line.startsWith("data:") && line.includes('"usage"')) {
        this.tokens = tokensOf(line.slice(5)) ?? this.tokens;
      }
    }
  }
}

/** Reads the totals out of a chat completion or one of its stream events. */
export function tokensOf(json: string): Tokens | undefined {
  try {
    const usage = (JSON.parse(json) as { usage?: Record<string, unknown> | null }).usage;
    if (usage === undefined || usage === null) return undefined;
    const count = (value: unknown) =>
      typeof value === "number" && value > 0 ? Math.floor(value) : 0;
    const details = usage.prompt_tokens_details as Record<string, unknown> | undefined;
    const cachedWrite = count(usage.cache_creation_input_tokens);
    return {
      input: count(usage.prompt_tokens),
      output: count(usage.completion_tokens),
      cached: count(details?.cached_tokens),
      ...(cachedWrite > 0 ? { cachedWrite } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Reads the totals out of a Messages-protocol response or one of its stream events. */
export function anthropicTokensOf(json: string): Tokens | undefined {
  try {
    const parsed = JSON.parse(json) as {
      type?: string;
      usage?: Record<string, unknown> | null;
      message?: { usage?: Record<string, unknown> | null } | null;
    };
    // A whole response, or the stream events that carry usage: message_start
    // for the input side, message_delta for the running output total.
    const usage =
      parsed.type === "message_start"
        ? parsed.message?.usage
        : (parsed.usage ?? parsed.message?.usage);
    if (usage === undefined || usage === null) return undefined;
    const count = (value: unknown) =>
      typeof value === "number" && value > 0 ? Math.floor(value) : 0;
    return {
      // Counted the way the ledger counts: everything that was read, cached or
      // not. The cache halves travel apart too, since they price differently;
      // billing subtracts them once out of this total. Reporting only the
      // uncached remainder here would subtract them twice.
      input:
        count(usage.input_tokens) +
        count(usage.cache_read_input_tokens) +
        count(usage.cache_creation_input_tokens),
      output: count(usage.output_tokens),
      cached: count(usage.cache_read_input_tokens),
      ...(count(usage.cache_creation_input_tokens) > 0
        ? { cachedWrite: count(usage.cache_creation_input_tokens) }
        : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * Finds the usage inside a Messages-protocol stream: input and cache tokens
 * come with message_start, the output total grows with every message_delta,
 * so the last one seen is the count.
 */
export class AnthropicUsageScanner {
  readonly #decoder = new TextDecoder();
  #partial = "";
  #input: Tokens | undefined;
  #output = 0;

  push(chunk: Uint8Array): void {
    const lines = (this.#partial + this.#decoder.decode(chunk, { stream: true })).split("\n");
    this.#partial = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:") || !line.includes('"usage"')) continue;
      const tokens = anthropicTokensOf(line.slice(5));
      if (tokens === undefined) continue;
      if (tokens.input > 0) this.#input = tokens;
      if (tokens.output > 0) this.#output = tokens.output;
    }
  }

  get tokens(): Tokens | undefined {
    if (this.#input === undefined && this.#output === 0) return undefined;
    return {
      input: this.#input?.input ?? 0,
      output: this.#output,
      cached: this.#input?.cached ?? 0,
      ...(this.#input?.cachedWrite !== undefined ? { cachedWrite: this.#input.cachedWrite } : {}),
    };
  }
}

/**
 * The organization's one way out to the model. Desktops send their requests
 * here with their session; the key for the model stays on the server, the
 * model is the one the organization chose, and every request is counted
 * against the person who made it.
 */
export class LlmService {
  readonly #db: Database;
  readonly #model: Config["model"];
  readonly #embedding: Config["embedding"];
  readonly #fetch: typeof fetch;
  readonly #models: ModelsService | undefined;
  readonly #projects: ProjectsService | undefined;
  readonly #policies: PolicyService | undefined;
  readonly #rpm: number;
  readonly #hits = new Map<string, number[]>();
  /**
   * Tokens reserved by requests still in flight, keyed per allowance pool.
   * The quota check reads the ledger, which a request only reaches when its
   * stream ends — without this table every concurrent request passes the gate
   * before any of them is counted, and a daily budget is overrun by the whole
   * wave. In memory on purpose: a crash drops the table together with the
   * requests it counted, so nothing leaks, and the budget being a soft cap
   * makes the lost wave acceptable. Multi-instance deployments share nothing
   * here; each instance bounds its own share.
   */
  readonly #inflight = new Map<string, number>();

  constructor(
    db: Database,
    config: Pick<Config, "model"> & Partial<Pick<Config, "embedding" | "llmRateRpm">>,
    upstream: typeof fetch = fetch,
    models?: ModelsService,
    projects?: ProjectsService,
    policies?: PolicyService,
  ) {
    this.#db = db;
    this.#model = config.model;
    this.#embedding = config.embedding;
    this.#fetch = upstream;
    this.#models = models;
    this.#projects = projects;
    this.#policies = policies;
    this.#rpm = config.llmRateRpm ?? 0;
  }

  /**
   * Per-person request throttle (FR-MG-07): at most `#rpm` chat requests a
   * minute, counted in a sliding window; 0 turns the throttle off. Daily
   * token budgets live in `remaining` — this one only paces bursts.
   */
  permit(userId: string, now = Date.now()): boolean {
    if (this.#rpm <= 0) return true;
    const since = now - 60_000;
    const hits = (this.#hits.get(userId) ?? []).filter((ts) => ts > since);
    if (hits.length >= this.#rpm) {
      this.#hits.set(userId, hits);
      return false;
    }
    hits.push(now);
    this.#hits.set(userId, hits);
    return true;
  }

  /** The model set in the server's environment, if any. */
  get #fallback(): Target | undefined {
    const model = this.#model;
    return model === undefined
      ? undefined
      : {
          key: model.name,
          name: model.name,
          baseUrl: model.baseUrl,
          model: model.name,
          apiKey: model.apiKey,
          contextTokens: model.contextTokens,
          dailyTokens: 0,
          inputPrice: 0,
          outputPrice: 0,
          internal: model.internal,
        };
  }

  #target(model: OrgModel): Target | undefined {
    const apiKey = this.#models?.keyOf(model);
    return apiKey === undefined
      ? undefined
      : {
          key: model.key,
          name: model.label,
          baseUrl: model.baseUrl,
          model: model.model,
          apiKey,
          contextTokens: model.contextTokens,
          dailyTokens: model.dailyTokens,
          inputPrice: model.inputPrice,
          outputPrice: model.outputPrice,
          cacheReadPrice: model.cacheReadPrice,
          cacheWritePrice: model.cacheWritePrice,
          internal: model.internal,
          ...(model.protocol === "anthropic" ? { protocol: "anthropic" as const } : {}),
        };
  }

  /** Whether `project` is registered as restricted; only internal models may serve it. */
  async restricted(org: string, project: string | undefined): Promise<boolean> {
    return project !== undefined && ((await this.#projects?.isRestricted(org, project)) ?? false);
  }

  /** The models this person may use for `project`, each with its key on hand, default first. */
  async available(
    org: string,
    role: string,
    project: string | undefined,
  ): Promise<{ targets: Target[]; preferred: Target | undefined; restricted: boolean }> {
    const restricted = await this.restricted(org, project);
    const models = (await this.#models?.list(org)) ?? [];
    const usable = models.filter((model) => mayUse(model, role, project, restricted));
    const targets = usable.flatMap((model) => {
      const target = this.#target(model);
      return target === undefined ? [] : [target];
    });
    const chosen = usable.find((model) => model.isDefault);
    // The environment's model counts only when it is allowed for the project: a
    // restricted project never falls back to a model that is not internal.
    const fallback =
      this.#fallback !== undefined && (!restricted || this.#fallback.internal)
        ? this.#fallback
        : undefined;
    const preferred =
      (chosen === undefined ? undefined : targets.find((target) => target.key === chosen.key)) ??
      // With models set up in the console, the environment's model is only used when none is.
      (models.length === 0 ? fallback : targets[0]);
    if (preferred !== undefined && !targets.includes(preferred)) targets.unshift(preferred);
    return { targets, preferred, restricted };
  }

  /** Where a request asking for `requested` goes: that model when the person may use it, else their default. */
  async choose(
    org: string,
    role: string,
    requested: unknown,
    project: string | undefined,
  ): Promise<Target | undefined> {
    const { targets, preferred } = await this.available(org, role, project);
    return targets.find((target) => target.key === requested) ?? preferred;
  }

  /** What a desktop needs to know to use the gateway, or `undefined` when there is nothing for this person. */
  async info(
    org: string,
    role: string,
    project: string | undefined,
  ): Promise<
    | { model: string; contextTokens: number; models: GatewayModel[]; restricted?: boolean }
    | undefined
  > {
    const { targets, preferred, restricted } = await this.available(org, role, project);
    return preferred === undefined
      ? undefined
      : {
          model: preferred.key,
          contextTokens: preferred.contextTokens,
          ...(restricted ? { restricted: true } : {}),
          models: targets.map((target) => ({
            id: target.key,
            name: target.name,
            contextTokens: target.contextTokens,
            inputPrice: target.inputPrice,
            outputPrice: target.outputPrice,
            ...(target.cacheReadPrice !== undefined
              ? { cacheReadPrice: target.cacheReadPrice }
              : {}),
            ...(target.cacheWritePrice !== undefined
              ? { cacheWritePrice: target.cacheWritePrice }
              : {}),
            ...(target.protocol === "anthropic" ? { protocol: "anthropic" as const } : {}),
          })),
        };
  }

  /**
   * How many tokens the person may still use today; `undefined` when there is no limit.
   * The server-wide allowance counts every model; a model's own allowance counts only it.
   * A project's and a department's budget each count every member's use under
   * that name (FR-MG-05): the smallest pool that is left decides.
   */
  async remaining(
    org: string,
    userId: string,
    now: number,
    target?: Target,
    project?: string,
    hold = 0,
  ): Promise<
    | {
        left: number;
        scope: "person" | "model" | "project" | "department";
        /** Releases the reservation when the request settles; undefined when none was taken. Idempotent. */
        release?: () => void;
      }
    | undefined
  > {
    // The reservation is registered before the first await, synchronously, so
    // a concurrent request always finds it in the table: check-then-hold would
    // leave the very window this exists to close. The caller's own hold is
    // added back into every pool's figure below — what matters is what *other*
    // in-flight requests have reserved. The department key joins late because
    // the person's department is itself a lookup; the person, model and
    // project pools — where a wave of one member's parallel runs hits — are
    // covered from the first synchronous step.
    const personKey = `person:${org}:${userId}`;
    const modelKey = target === undefined ? undefined : `model:${org}:${userId}:${target.key}`;
    const projectKey = project === undefined ? undefined : `project:${org}:${project}`;
    const keys = [personKey, modelKey, projectKey].filter(
      (key): key is string => key !== undefined,
    );
    let departmentKey: string | undefined;
    let released = false;
    const release =
      hold > 0
        ? () => {
            if (released) return;
            released = true;
            for (const key of departmentKey === undefined ? keys : [...keys, departmentKey]) {
              const left = (this.#inflight.get(key) ?? 0) - hold;
              if (left > 0) this.#inflight.set(key, left);
              else this.#inflight.delete(key);
            }
          }
        : undefined;
    if (hold > 0) {
      for (const key of keys) this.#inflight.set(key, (this.#inflight.get(key) ?? 0) + hold);
    }
    const inflight = (key: string) => Math.max(0, (this.#inflight.get(key) ?? 0) - hold);
    try {
      return await this.#pools(
        org,
        userId,
        new Date(now - DAY),
        target,
        project,
        inflight,
        hold,
        (key) => {
          departmentKey = key;
        },
        release,
      );
    } catch (error) {
      release?.();
      throw error;
    }
  }

  /** The allowance pools of `remaining`, split out so its hold bookkeeping never entangles a throw. */
  async #pools(
    org: string,
    userId: string,
    since: Date,
    target: Target | undefined,
    project: string | undefined,
    inflight: (key: string) => number,
    hold: number,
    departmentFound: (key: string | undefined) => void,
    release?: () => void,
  ): Promise<
    | {
        left: number;
        scope: "person" | "model" | "project" | "department";
        release?: () => void;
      }
    | undefined
  > {
    const personKey = `person:${org}:${userId}`;
    const modelKey = target === undefined ? undefined : `model:${org}:${userId}:${target.key}`;
    const projectKey = project === undefined ? undefined : `project:${org}:${project}`;
    const used = async (column: "user" | "model" | "project" | "department", name?: string) =>
      this.#db.within(org, async (db) => {
        const result = (await db.execute(
          column === "user"
            ? sql`select coalesce(sum(input_tokens + output_tokens), 0)::bigint as used from model_usage
                where user_id = ${userId} and created_at > ${since}`
            : column === "model"
              ? sql`select coalesce(sum(input_tokens + output_tokens), 0)::bigint as used from model_usage
                where user_id = ${userId} and created_at > ${since} and model = ${name ?? ""}`
              : column === "project"
                ? sql`select coalesce(sum(input_tokens + output_tokens), 0)::bigint as used from model_usage
                where project = ${name ?? ""} and created_at > ${since}`
                : sql`select coalesce(sum(input_tokens + output_tokens), 0)::bigint as used from model_usage
                where department = ${name ?? ""} and created_at > ${since}`,
        )) as unknown as { rows: { used: string | number }[] };
        return Number(result.rows[0]?.used ?? 0);
      });
    const left: { left: number; scope: "person" | "model" | "project" | "department" }[] = [];
    const overall = this.#model?.dailyTokens ?? 0;
    if (overall > 0) {
      left.push({ left: overall - (await used("user")) - inflight(personKey), scope: "person" });
    }
    if (target !== undefined && target.dailyTokens > 0) {
      left.push({
        left: target.dailyTokens - (await used("model", target.key)) - inflight(modelKey ?? ""),
        scope: "model",
      });
    }
    if (project !== undefined) {
      const budget = await this.#db.within(org, async (db) => {
        const [row] = await db
          .select({ dailyTokens: projects.dailyTokens })
          .from(projects)
          .where(eq(projects.key, project))
          .limit(1);
        return row?.dailyTokens ?? 0;
      });
      if (budget > 0) {
        left.push({
          left: budget - (await used("project", project)) - inflight(projectKey ?? ""),
          scope: "project",
        });
      }
    }
    if (this.#policies !== undefined) {
      const department = await this.#db.within(org, async (db) => {
        const [row] = await db
          .select({ department: users.department })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1);
        return row?.department ?? "";
      });
      const budget =
        department === "" ? 0 : ((await this.#policies.departmentBudgets(org))[department] ?? 0);
      if (budget > 0) {
        let departmentKey: string | undefined;
        if (hold > 0 && department !== "") {
          departmentKey = `dept:${org}:${department}`;
          this.#inflight.set(departmentKey, (this.#inflight.get(departmentKey) ?? 0) + hold);
          departmentFound(departmentKey);
        }
        left.push({
          left: budget - (await used("department", department)) - inflight(departmentKey ?? ""),
          scope: "department",
        });
      }
    }
    if (left.length === 0) {
      release?.();
      return undefined;
    }
    const tightest = left.reduce((a, b) => (a.left <= b.left ? a : b));
    return {
      left: Math.max(0, tightest.left),
      scope: tightest.scope,
      ...(release === undefined ? {} : { release }),
    };
  }

  /**
   * Sends a chat request to the chosen model on the person's behalf. The model
   * named in the request is replaced by the target's, and usage totals are
   * always requested so the request can be counted.
   */
  forward(target: Target, body: Record<string, unknown>, signal: AbortSignal): Promise<Response> {
    const streaming = body.stream === true;
    return this.#fetch(`${target.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${target.apiKey}`,
      },
      body: JSON.stringify({
        ...body,
        model: target.model,
        ...(streaming ? { stream_options: { include_usage: true } } : {}),
      }),
      signal,
    });
  }

  /**
   * Sends a Messages-protocol request to the chosen model on the person's
   * behalf. Streaming is how this protocol is always spoken here; usage
   * arrives inside the stream itself.
   */
  forwardAnthropic(
    target: Target,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Response> {
    return this.#fetch(`${target.baseUrl}/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": target.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({ ...body, model: target.model }),
      signal,
    });
  }

  /**
   * The embedding model a project's code may be sent to, if any: none for a
   * restricted project unless the model is internal.
   */
  async embeddingTarget(
    org: string,
    project: string | undefined,
  ): Promise<{ target: Target | undefined; restricted: boolean }> {
    const restricted = await this.restricted(org, project);
    const model = this.#embedding;
    if (model === undefined || (restricted && !model.internal))
      return { target: undefined, restricted };
    return {
      restricted,
      target: {
        key: `embedding:${model.name}`,
        name: model.name,
        baseUrl: model.baseUrl,
        model: model.name,
        apiKey: model.apiKey,
        contextTokens: 0,
        dailyTokens: 0,
        inputPrice: 0,
        outputPrice: 0,
        internal: model.internal,
      },
    };
  }

  /** Sends texts to the embedding model on the person's behalf; the model named is always the target's. */
  embed(target: Target, input: string[], signal: AbortSignal): Promise<Response> {
    return this.#fetch(`${target.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(target.apiKey === "" ? {} : { authorization: `Bearer ${target.apiKey}` }),
      },
      body: JSON.stringify({ model: target.model, input }),
      signal,
    });
  }

  /** Sends the smallest request to a model from the console and says how it went. */
  async test(
    model: OrgModel,
  ): Promise<{ ok: boolean; status?: number; ms: number; message: string }> {
    const target = this.#target(model);
    if (target === undefined) {
      return { ok: false, ms: 0, message: `the server has no ${model.keyEnv} variable set` };
    }
    const started = Date.now();
    try {
      // The probe speaks the protocol the model is registered with: an
      // Anthropic endpoint has no /chat/completions to answer.
      const response =
        target.protocol === "anthropic"
          ? await this.forwardAnthropic(
              target,
              { messages: [{ role: "user", content: "ping" }], max_tokens: 1 },
              AbortSignal.timeout(20_000),
            )
          : await this.forward(
              target,
              { messages: [{ role: "user", content: "ping" }], max_tokens: 1, stream: false },
              AbortSignal.timeout(20_000),
            );
      const text = response.ok ? "" : (await response.text()).slice(0, 300);
      return {
        ok: response.ok,
        status: response.status,
        ms: Date.now() - started,
        message: response.ok ? "connected" : text,
      };
    } catch (error) {
      return { ok: false, ms: Date.now() - started, message: (error as Error).message };
    }
  }

  /** Counts a finished request against the person who made it. */
  async record(
    org: string,
    user: SessionUser,
    status: number,
    tokens: Tokens | undefined,
    target?: Target,
    project?: string,
  ): Promise<void> {
    // Callers that build the user themselves (the review bot) may not carry the
    // member's department; look it up so the department budget counts this too.
    const department =
      user.department ??
      (await this.#db.within(org, async (db) => {
        const [row] = await db
          .select({ department: users.department })
          .from(users)
          .where(eq(users.id, user.id))
          .limit(1);
        return row?.department ?? "";
      }));
    await this.#db.within(org, (db) =>
      db.insert(modelUsage).values({
        orgId: org,
        userId: user.id,
        login: user.login,
        model: target?.key ?? this.#model?.name ?? "",
        project: project ?? "",
        department,
        status,
        inputTokens: tokens?.input ?? 0,
        outputTokens: tokens?.output ?? 0,
        cachedTokens: tokens?.cached ?? 0,
        cachedWriteTokens: tokens?.cachedWrite ?? 0,
      }),
    );
  }

  /** Use and cost per model over the last `days` days, costliest first. */
  async costs(org: string, days: number, now: number): Promise<ModelCost[]> {
    const since = new Date(now - Math.min(Math.max(1, days), 366) * DAY);
    const prices = new Map(
      ((await this.#models?.list(org)) ?? []).map((model) => [model.key, model] as const),
    );
    return this.#db.within(org, async (db) => {
      const result = (await db.execute(
        sql`select model, count(*)::int as requests,
                   coalesce(sum(input_tokens), 0)::bigint as input,
                   coalesce(sum(output_tokens), 0)::bigint as output,
                   coalesce(sum(cached_tokens), 0)::bigint as cached,
                   coalesce(sum(cached_write_tokens), 0)::bigint as cached_write
            from model_usage where created_at > ${since} group by model`,
      )) as unknown as {
        rows: {
          model: string;
          requests: number;
          input: string | number;
          output: string | number;
          cached: string | number;
          cached_write: string | number;
        }[];
      };
      return result.rows
        .map((row) => {
          const price = prices.get(row.model);
          const input = Number(row.input);
          const output = Number(row.output);
          const cached = Number(row.cached);
          const cachedWrite = Number(row.cached_write);
          // Plain input bills at input_price; cache reads and writes at their
          // own price when set, at input_price otherwise.
          const plain = Math.max(0, input - cached - cachedWrite);
          const cost =
            price === undefined
              ? 0
              : (plain * price.inputPrice +
                  cached * (price.cacheReadPrice || price.inputPrice) +
                  cachedWrite * (price.cacheWritePrice || price.inputPrice) +
                  output * price.outputPrice) /
                1_000_000;
          return {
            model: row.model,
            requests: row.requests,
            inputTokens: input,
            outputTokens: output,
            cachedTokens: cached,
            cachedWriteTokens: cachedWrite,
            cost: Math.round(cost * 10_000) / 10_000,
          };
        })
        .sort((a, b) => b.cost - a.cost || b.inputTokens - a.inputTokens);
    });
  }

  /** Use per project over the last `days` days, costliest first; "" covers work outside a project. */
  async byProject(org: string, days: number, now: number): Promise<ProjectUsage[]> {
    const since = new Date(now - Math.min(Math.max(1, days), 366) * DAY);
    const prices = new Map(
      ((await this.#models?.list(org)) ?? []).map((model) => [model.key, model] as const),
    );
    return this.#db.within(org, async (db) => {
      // Members are distinct per project, so they are counted apart from the
      // per-model rows the cost needs.
      const totals = (await db.execute(
        sql`select project, count(*)::int as requests,
                   count(distinct login)::int as members,
                   coalesce(sum(input_tokens), 0)::bigint as input,
                   coalesce(sum(output_tokens), 0)::bigint as output
            from model_usage where created_at > ${since}
            group by project`,
      )) as unknown as {
        rows: {
          project: string;
          requests: number;
          members: number;
          input: string | number;
          output: string | number;
        }[];
      };
      const byModel = (await db.execute(
        sql`select project, model,
                   coalesce(sum(input_tokens), 0)::bigint as input,
                   coalesce(sum(output_tokens), 0)::bigint as output
            from model_usage where created_at > ${since}
            group by project, model`,
      )) as unknown as {
        rows: { project: string; model: string; input: string | number; output: string | number }[];
      };
      const cost = new Map<string, number>();
      for (const row of byModel.rows) {
        const price = prices.get(row.model);
        if (price === undefined) continue;
        const part =
          (Number(row.input) * price.inputPrice + Number(row.output) * price.outputPrice) /
          1_000_000;
        cost.set(row.project, (cost.get(row.project) ?? 0) + part);
      }
      return totals.rows
        .map((row) => ({
          project: row.project,
          requests: row.requests,
          members: row.members,
          inputTokens: Number(row.input),
          outputTokens: Number(row.output),
          cost: Math.round((cost.get(row.project) ?? 0) * 10_000) / 10_000,
        }))
        .sort((a, b) => b.cost - a.cost || b.inputTokens - a.inputTokens);
    });
  }

  /** Relayed use per UTC day over the last `days` days, oldest first. */
  async trend(org: string, days: number, now: number): Promise<UsageDay[]> {
    const since = new Date(now - Math.min(Math.max(1, days), 366) * DAY);
    return this.#db.within(org, async (db) => {
      const result = (await db.execute(
        sql`select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
                   count(*)::int as requests,
                   coalesce(sum(input_tokens), 0)::bigint as input,
                   coalesce(sum(output_tokens), 0)::bigint as output
            from model_usage where created_at > ${since}
            group by 1 order by 1`,
      )) as unknown as {
        rows: { day: string; requests: number; input: string | number; output: string | number }[];
      };
      return result.rows.map((row) => ({
        day: row.day,
        requests: row.requests,
        inputTokens: Number(row.input),
        outputTokens: Number(row.output),
      }));
    });
  }

  /** What each person used over the last `days` days, heaviest first. */
  usage(org: string, days: number, now: number): Promise<ModelUsage[]> {
    const since = new Date(now - Math.min(Math.max(1, days), 366) * DAY);
    return this.#db.within(org, async (db) => {
      const result = (await db.execute(
        sql`select login,
                   count(*)::int as requests,
                   count(*) filter (where status >= 400)::int as failed,
                   coalesce(sum(input_tokens), 0)::bigint as input,
                   coalesce(sum(output_tokens), 0)::bigint as output,
                   coalesce(sum(cached_tokens), 0)::bigint as cached,
                   max(created_at) as last
            from model_usage where created_at > ${since}
            group by login order by sum(input_tokens + output_tokens) desc, login`,
      )) as unknown as {
        rows: {
          login: string;
          requests: number;
          failed: number;
          input: string | number;
          output: string | number;
          cached: string | number;
          last: Date | string;
        }[];
      };
      return result.rows.map((row) => ({
        login: row.login,
        requests: row.requests,
        failed: row.failed,
        inputTokens: Number(row.input),
        outputTokens: Number(row.output),
        cachedTokens: Number(row.cached),
        lastAt: new Date(row.last).getTime(),
      }));
    });
  }

  /**
   * Adoption and protection for the console (FR-AD-04), all over the same
   * `days` window: who uses the agent, the calls the policy held back
   * (denied/refused/blocked in the audit feed) and what became of the code
   * the agent submitted for review.
   */
  async adoption(org: string, days: number, now: number): Promise<AdoptionStats> {
    const since = new Date(now - Math.min(Math.max(1, days), 366) * DAY);
    const sinceMs = since.getTime();
    return this.#db.within(org, async (db) => {
      const fetch = async <T>(query: SQL): Promise<T[]> =>
        ((await db.execute(query)) as unknown as { rows: T[] }).rows;
      const [members, active, blocked, blockedByTool, blockedByDay, submissions, approvals] =
        await Promise.all([
          fetch<{ n: number }>(sql`select count(*)::int as n from users where status = 'active'`),
          fetch<{ n: number }>(
            sql`select count(distinct user_id)::int as n from model_usage where created_at > ${since}`,
          ),
          fetch<{ n: number }>(
            sql`select count(*)::int as n from audit_events
                where ts >= ${sinceMs} and decision in ('denied', 'refused', 'blocked')`,
          ),
          fetch<{ key: string; count: number }>(
            sql`select tool as key, count(*)::int as count from audit_events
                where ts >= ${sinceMs} and decision in ('denied', 'refused', 'blocked')
                group by tool order by count desc, tool limit 10`,
          ),
          fetch<{ day: string; count: number }>(
            sql`select to_char(to_timestamp(ts / 1000.0) at time zone 'UTC', 'YYYY-MM-DD') as day,
                       count(*)::int as count from audit_events
                where ts >= ${sinceMs} and decision in ('denied', 'refused', 'blocked')
                group by 1 order by 1`,
          ),
          fetch<{ key: string; count: number }>(
            sql`select status as key, count(*)::int as count from runner_submissions
                where created_at > ${since} group by status order by count desc, status`,
          ),
          fetch<{ key: string; count: number }>(
            sql`select status as key, count(*)::int as count from approvals
                where created_at > ${since} group by status order by count desc, status`,
          ),
        ]);
      const named = (rows: { key: string; count: number }[]) =>
        rows.map((row) => ({ status: row.key, count: Number(row.count) }));
      return {
        members: Number(members[0]?.n ?? 0),
        activeUsers: Number(active[0]?.n ?? 0),
        blocked: Number(blocked[0]?.n ?? 0),
        blockedByTool: blockedByTool.map((row) => ({ tool: row.key, count: Number(row.count) })),
        blockedByDay: blockedByDay.map((row) => ({ day: row.day, count: Number(row.count) })),
        submissions: named(submissions),
        approvals: named(approvals),
      };
    });
  }
}
