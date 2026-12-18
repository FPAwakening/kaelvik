import type { ServerResponse } from "node:http";
import { resolveLocale, translator } from "@kaelvik/i18n";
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
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { AuditService } from "./audit.service.js";
import { ApiError } from "./errors.js";
import { CapabilityGuard, RequireCapability, type WithCaller } from "./guards.js";
import {
  AnthropicUsageScanner,
  anthropicTokensOf,
  LlmService,
  type Target,
  tokensOf,
  UsageScanner,
} from "./llm.service.js";
import { ModelsService, validModel } from "./models.service.js";
import { scrubChatBody, scrubEmbeddingInput, scrubMessagesBody } from "./outbound.js";
import { PolicyService } from "./policy.service.js";
import { ProjectsService } from "./projects.service.js";

/** The project a desktop says a request is for, from its header; undefined outside one. */
export function projectOf(request: WithCaller): string | undefined {
  const headers = (request as unknown as { headers?: Record<string, unknown> }).headers;
  const raw = headers?.["x-kaelvik-project"] ?? headers?.["x-cirqua-project"];
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  // Project keys are repositories, owner/name; anything else is not a project.
  return /^[a-z0-9][a-z0-9._-]{0,49}\/[a-z0-9][a-z0-9._-]{0,99}$/.test(value) ? value : undefined;
}

/** The language a caller's messages are written in, from its Accept-Language header. */
function localeOf(request: WithCaller) {
  const headers = (request as unknown as { headers?: Record<string, unknown> }).headers;
  const raw = headers?.["accept-language"];
  const wanted =
    typeof raw === "string" ? raw.split(",").map((item) => item.split(";")[0] ?? "") : [];
  return resolveLocale(wanted, "zh-CN");
}

/** What the person is told when a daily allowance runs out, naming the pool that is empty (FR-MG-05). */
function quotaMessage(
  scope: "person" | "model" | "project" | "department",
  request: WithCaller,
): string {
  const t = translator(localeOf(request));
  switch (scope) {
    case "project":
      return t("srv.quota.project");
    case "department":
      return t("srv.quota.department");
    default:
      return t("srv.quota.personal");
  }
}

/**
 * What a relayed request is expected to cost, in tokens, for the in-flight
 * reservation: the serialized input at the usual four characters a token,
 * plus a flat reserve for the answer. Only the order of magnitude matters —
 * the reservation exists so a wave of concurrent requests sees itself in the
 * quota check, and the exact spend is settled into the ledger when the stream
 * ends either way.
 */
function estimateTokens(body: unknown): number {
  try {
    return Math.ceil(JSON.stringify(body).length / 4) + 4096;
  } catch {
    return 8192;
  }
}

interface RawReply {
  /** Tells the framework the response is being written by hand. */
  hijack(): void;
  raw: ServerResponse;
}

@Controller("v1")
export class LlmController {
  constructor(
    @Inject(LlmService) private readonly llm: LlmService,
    @Inject(ModelsService) private readonly models: ModelsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(PolicyService) private readonly policies: PolicyService,
    @Inject(ProjectsService) private readonly projects: ProjectsService,
  ) {}

  /**
   * The project the request claims, honored only where the directory agrees.
   * A registered project the caller is not in is theirs to name but not to
   * use: its budget, its models and its allowances are for its members, so
   * the request is refused and the refusal is recorded. A repository nobody
   * registered has no membership to check.
   */
  async #projectFor(
    org: string,
    user: { id: string; login: string; role: "admin" | "member"; capabilities: string[] },
    request: WithCaller,
  ): Promise<string | undefined> {
    const named = projectOf(request);
    if (named === undefined) return undefined;
    const standing = await this.projects.roleIn(org, named, user);
    if (standing?.role !== "none") return named;
    await this.audit
      .record(org, user.login, {
        tool: "llm",
        target: named,
        decision: "refused",
        detail: "not a member of the named project",
      })
      .catch(() => undefined);
    throw new ApiError(
      403,
      "not_project_member",
      translator(localeOf(request))("srv.restricted.notMember"),
    );
  }

  /** Whether this server relays model requests for this person, and which models they may choose. */
  @Get("llm/info")
  @UseGuards(CapabilityGuard)
  @RequireCapability("agent.use")
  async info(@Req() request: WithCaller): Promise<{
    enabled: boolean;
    model?: string;
    contextTokens?: number;
    models?: GatewayModel[];
    /** Set when the project is restricted: only models inside the organization's network may serve it. */
    restricted?: boolean;
    /** The embedding model code search may use for this project (ADR 0030), when there is one. */
    embedding?: { model: string };
  }> {
    const { org, user } = request.caller ?? {};
    if (org === undefined || user === undefined) {
      throw new ApiError(401, "unauthorized", "Sign in first.");
    }
    const project = await this.#projectFor(org, user, request);
    const info = await this.llm.info(org, user.role, project);
    const { target: embedding } = await this.llm.embeddingTarget(org, project);
    const embeds = embedding === undefined ? {} : { embedding: { model: embedding.model } };
    return info === undefined
      ? {
          enabled: false,
          ...((await this.llm.restricted(org, project)) ? { restricted: true } : {}),
          ...embeds,
        }
      : { enabled: true, ...info, ...embeds };
  }

  /**
   * Relays an embedding request for code search (ADR 0030) to the
   * organization's embedding model. A restricted project's code only ever
   * goes to an internal one; a refusal is on the record. Neither the texts
   * nor the vectors are kept.
   */
  @Post("llm/embeddings")
  @HttpCode(200)
  @UseGuards(CapabilityGuard)
  @RequireCapability("agent.use")
  async embeddings(@Req() request: WithCaller, @Body() body: unknown): Promise<unknown> {
    const { org, user } = request.caller ?? {};
    if (org === undefined || user === undefined) {
      throw new ApiError(401, "unauthorized", "Sign in first.");
    }
    const project = await this.#projectFor(org, user, request);
    const { target, restricted } = await this.llm.embeddingTarget(org, project);
    if (target === undefined) {
      if (restricted) {
        await this.audit
          .record(org, user.login, {
            tool: "llm",
            target: project ?? "",
            decision: "refused",
            detail: "restricted project has no internal embedding model to relay to",
          })
          .catch(() => undefined);
        throw new ApiError(
          403,
          "project_restricted",
          translator(localeOf(request))("srv.restricted.embedding"),
        );
      }
      throw new ApiError(
        404,
        "embedding_disabled",
        "This server does not relay embedding requests.",
      );
    }
    const raw = (body as { input?: unknown } | null)?.input;
    const input = typeof raw === "string" ? [raw] : raw;
    if (
      !Array.isArray(input) ||
      input.length === 0 ||
      input.length > 256 ||
      !input.every((item) => typeof item === "string" && item.length <= 32_000)
    ) {
      throw new ApiError(400, "invalid_request", "input must be 1 to 256 strings");
    }
    const remaining = await this.llm.remaining(
      org,
      user.id,
      Date.now(),
      target,
      project,
      estimateTokens(input),
    );
    if (remaining !== undefined && remaining.left <= 0) {
      remaining.release?.();
      throw new ApiError(403, "quota_exceeded", quotaMessage(remaining.scope, request));
    }
    try {
      return await this.#embeddingsRelay(input, target, project, org, user);
    } finally {
      remaining?.release?.();
    }
  }

  /** The embeddings relay proper, held inside the quota reservation of `embeddings`. */
  async #embeddingsRelay(
    input: unknown,
    target: Target,
    project: string | undefined,
    org: string,
    user: SessionUser,
  ): Promise<unknown> {
    // The gateway is the last thing a request passes on its way out; whatever
    // the desktop's own check missed is masked here too, and goes on the record.
    const scrubbed = scrubEmbeddingInput(input as string[], await this.policies.networkNames(org));
    if (scrubbed.count > 0) {
      await this.audit
        .record(org, user.login, {
          tool: "llm",
          target: project ?? "",
          decision: "redacted",
          detail: `${scrubbed.count} sensitive span(s) masked in embedding input`,
        })
        .catch(() => undefined);
    }
    let upstream: Response;
    try {
      upstream = await this.llm.embed(target, scrubbed.input, AbortSignal.timeout(120_000));
    } catch (error) {
      await this.llm.record(org, user, 502, undefined, target, project);
      throw new ApiError(502, "model_unreachable", (error as Error).message, true);
    }
    const text = await upstream.text();
    const tokens = upstream.ok ? tokensOf(text) : undefined;
    await this.llm
      .record(org, user, upstream.status, tokens, target, project)
      .catch(() => undefined);
    if (!upstream.ok) {
      const retryable = upstream.status === 429 || upstream.status >= 500;
      throw new ApiError(upstream.status, "model_error", text.slice(0, 2000), retryable);
    }
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new ApiError(502, "model_error", "the embedding model did not answer with JSON");
    }
  }

  /**
   * Relays a chat request to the organization's model, in the same shape the
   * model itself accepts, streaming the answer back as it arrives.
   */
  @Post("llm/chat/completions")
  @UseGuards(CapabilityGuard)
  @RequireCapability("agent.use")
  async chat(
    @Req() request: WithCaller,
    @Body() body: unknown,
    @Res() reply: RawReply,
  ): Promise<void> {
    const { org, user } = request.caller ?? {};
    if (org === undefined || user === undefined) {
      throw new ApiError(401, "unauthorized", "Sign in first.");
    }
    const project = await this.#projectFor(org, user, request);
    const { targets, preferred, restricted } = await this.llm.available(org, user.role, project);
    // Only models that speak this protocol may serve it; a Messages-protocol
    // upstream cannot answer a chat completions request, however it is ranked.
    const speakers = targets.filter((candidate) => candidate.protocol !== "anthropic");
    const target =
      speakers.find((candidate) => candidate.key === (body as { model?: unknown } | null)?.model) ??
      (preferred?.protocol === "anthropic" ? undefined : preferred) ??
      speakers[0];
    if (target === undefined) {
      if (restricted) {
        // A restricted request that found no internal model is refused, never
        // quietly sent to an outside one — and the refusal is on the record.
        await this.audit
          .record(org, user.login, {
            tool: "llm",
            target: project ?? "",
            decision: "refused",
            detail: "restricted project has no internal model to relay to",
          })
          .catch(() => undefined);
        throw new ApiError(
          403,
          "project_restricted",
          translator(localeOf(request))("srv.restricted.model"),
        );
      }
      throw new ApiError(404, "gateway_disabled", "This server does not relay model requests.");
    }
    if (
      typeof body !== "object" ||
      body === null ||
      !Array.isArray((body as { messages?: unknown }).messages)
    ) {
      throw new ApiError(400, "invalid_request", "messages is required");
    }
    if (!this.llm.permit(user.id)) {
      throw new ApiError(
        429,
        "rate_limited",
        "Too many model requests in a minute; wait a moment.",
        true,
      );
    }
    const remaining = await this.llm.remaining(
      org,
      user.id,
      Date.now(),
      target,
      project,
      estimateTokens(body),
    );
    if (remaining !== undefined && remaining.left <= 0) {
      // 403 rather than 429: the desktop retries a 429, and retrying cannot help until tomorrow.
      remaining.release?.();
      throw new ApiError(403, "quota_exceeded", quotaMessage(remaining.scope, request));
    }

    // If the desktop goes away, stop paying for an answer nobody will read.
    // The reservation settles here too: every way out — the stream ending, the
    // desktop leaving mid-answer, an error thrown before the hijack — ends in
    // this response closing, so the hold can never outlive the request.
    const abort = new AbortController();
    reply.raw.on("close", () => {
      if (!reply.raw.writableEnded) abort.abort();
      remaining?.release?.();
    });

    const scrubbed = scrubChatBody(
      body as Record<string, unknown>,
      await this.policies.networkNames(org),
    );
    if (scrubbed.count > 0) {
      await this.audit
        .record(org, user.login, {
          tool: "llm",
          target: project ?? "",
          decision: "redacted",
          detail: `${scrubbed.count} sensitive span(s) masked before relay`,
        })
        .catch(() => undefined);
    }
    // Multi-upstream failover (FR-MG-07): a transient failure on the chosen
    // model moves the request to the next one this person may use, in the
    // console's declared order. Every attempt goes on the record under the
    // upstream that received it.
    const candidates = [target, ...speakers.filter((candidate) => candidate.key !== target.key)];
    let upstream: Response | undefined;
    let servedBy = target;
    for (const candidate of candidates) {
      const last = candidate === candidates[candidates.length - 1];
      try {
        upstream = await this.llm.forward(candidate, scrubbed.body, abort.signal);
      } catch (error) {
        if (abort.signal.aborted) return;
        await this.llm.record(org, user, 502, undefined, candidate, project).catch(() => undefined);
        if (last) {
          throw new ApiError(502, "model_unreachable", (error as Error).message, true);
        }
        continue;
      }
      if (upstream.ok) {
        servedBy = candidate;
        break;
      }
      const text = (await upstream.text()).slice(0, 2000);
      await this.llm
        .record(org, user, upstream.status, undefined, candidate, project)
        .catch(() => undefined);
      // The status is passed on so the desktop can tell "wait and retry" from "this will never work".
      const retryable = upstream.status === 429 || upstream.status >= 500;
      if (!retryable || last) {
        const wait = upstream.headers.get("retry-after");
        if (wait !== null) reply.raw.setHeader("retry-after", wait);
        throw new ApiError(upstream.status, "model_error", text, retryable);
      }
    }
    if (upstream === undefined) {
      throw new ApiError(502, "model_unreachable", "no upstream answered", true);
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
    });
    const scanner = new UsageScanner();
    const whole: Uint8Array[] = [];
    const streaming = (body as { stream?: unknown }).stream === true;
    try {
      if (upstream.body !== null) {
        for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
          if (streaming) scanner.push(chunk);
          else whole.push(chunk);
          reply.raw.write(chunk);
        }
      }
    } catch {
      // The model or the desktop went away mid-answer; what was sent has been sent.
    } finally {
      reply.raw.end();
      const tokens = streaming ? scanner.tokens : tokensOf(Buffer.concat(whole).toString("utf8"));
      await this.llm.record(org, user, 200, tokens, servedBy, project).catch(() => undefined);
    }
  }

  /**
   * Relays a Messages-protocol request to the organization's model, streaming
   * the answer back as it arrives. Same pipeline as the chat relay — sign-in,
   * allowance, masking, failover, counting — restricted to the models that
   * speak this protocol, so a desktop whose model does gets its native cache
   * breakpoints and signed thinking back.
   */
  @Post("llm/messages")
  @UseGuards(CapabilityGuard)
  @RequireCapability("agent.use")
  async messages(
    @Req() request: WithCaller,
    @Body() body: unknown,
    @Res() reply: RawReply,
  ): Promise<void> {
    const { org, user } = request.caller ?? {};
    if (org === undefined || user === undefined) {
      throw new ApiError(401, "unauthorized", "Sign in first.");
    }
    const project = await this.#projectFor(org, user, request);
    const { targets, preferred, restricted } = await this.llm.available(org, user.role, project);
    // Only models that speak this protocol may serve it; failover between
    // protocols is impossible, the request bodies are not interchangeable.
    const speakers = targets.filter((candidate) => candidate.protocol === "anthropic");
    const target =
      speakers.find((candidate) => candidate.key === (body as { model?: unknown } | null)?.model) ??
      (preferred?.protocol === "anthropic" ? preferred : undefined) ??
      speakers[0];
    if (target === undefined) {
      if (restricted) {
        await this.audit
          .record(org, user.login, {
            tool: "llm",
            target: project ?? "",
            decision: "refused",
            detail: "restricted project has no internal model to relay to",
          })
          .catch(() => undefined);
        throw new ApiError(
          403,
          "project_restricted",
          translator(localeOf(request))("srv.restricted.model"),
        );
      }
      throw new ApiError(
        404,
        "gateway_disabled",
        "This server relays no model that speaks this protocol.",
      );
    }
    if (
      typeof body !== "object" ||
      body === null ||
      !Array.isArray((body as { messages?: unknown }).messages)
    ) {
      throw new ApiError(400, "invalid_request", "messages is required");
    }
    if (!this.llm.permit(user.id)) {
      throw new ApiError(
        429,
        "rate_limited",
        "Too many model requests in a minute; wait a moment.",
        true,
      );
    }
    const remaining = await this.llm.remaining(
      org,
      user.id,
      Date.now(),
      target,
      project,
      estimateTokens(body),
    );
    if (remaining !== undefined && remaining.left <= 0) {
      remaining.release?.();
      throw new ApiError(403, "quota_exceeded", quotaMessage(remaining.scope, request));
    }

    // If the desktop goes away, stop paying for an answer nobody will read.
    // The reservation settles on close, exactly as in the chat relay.
    const abort = new AbortController();
    reply.raw.on("close", () => {
      if (!reply.raw.writableEnded) abort.abort();
      remaining?.release?.();
    });

    const scrubbed = scrubMessagesBody(
      body as Record<string, unknown>,
      await this.policies.networkNames(org),
    );
    if (scrubbed.count > 0) {
      await this.audit
        .record(org, user.login, {
          tool: "llm",
          target: project ?? "",
          decision: "redacted",
          detail: `${scrubbed.count} sensitive span(s) masked before relay`,
        })
        .catch(() => undefined);
    }
    const candidates = [target, ...speakers.filter((candidate) => candidate.key !== target.key)];
    let upstream: Response | undefined;
    let servedBy = target;
    for (const candidate of candidates) {
      const last = candidate === candidates[candidates.length - 1];
      try {
        upstream = await this.llm.forwardAnthropic(candidate, scrubbed.body, abort.signal);
      } catch (error) {
        if (abort.signal.aborted) return;
        await this.llm.record(org, user, 502, undefined, candidate, project).catch(() => undefined);
        if (last) {
          throw new ApiError(502, "model_unreachable", (error as Error).message, true);
        }
        continue;
      }
      if (upstream.ok) {
        servedBy = candidate;
        break;
      }
      const text = (await upstream.text()).slice(0, 2000);
      await this.llm
        .record(org, user, upstream.status, undefined, candidate, project)
        .catch(() => undefined);
      const retryable = upstream.status === 429 || upstream.status >= 500;
      if (!retryable || last) {
        const wait = upstream.headers.get("retry-after");
        if (wait !== null) reply.raw.setHeader("retry-after", wait);
        throw new ApiError(upstream.status, "model_error", text, retryable);
      }
    }
    if (upstream === undefined) {
      throw new ApiError(502, "model_unreachable", "no upstream answered", true);
    }

    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
    });
    const scanner = new AnthropicUsageScanner();
    const whole: Uint8Array[] = [];
    const streaming = (body as { stream?: unknown }).stream === true;
    try {
      if (upstream.body !== null) {
        for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
          if (streaming) scanner.push(chunk);
          else whole.push(chunk);
          reply.raw.write(chunk);
        }
      }
    } catch {
      // The model or the desktop went away mid-answer; what was sent has been sent.
    } finally {
      reply.raw.end();
      const tokens = streaming
        ? scanner.tokens
        : anthropicTokensOf(Buffer.concat(whole).toString("utf8"));
      await this.llm.record(org, user, 200, tokens, servedBy, project).catch(() => undefined);
    }
  }

  /** The gateway's models, for the console; keys are never included. */
  @Get("admin/models")
  @UseGuards(CapabilityGuard)
  @RequireCapability("models.manage")
  listModels(@Req() request: WithCaller): Promise<OrgModel[]> {
    return this.models.list(this.#org(request));
  }

  @Put("admin/models")
  @HttpCode(204)
  @UseGuards(CapabilityGuard)
  @RequireCapability("models.manage")
  async saveModel(@Req() request: WithCaller, @Body() body: unknown): Promise<void> {
    const model = validModel(body);
    const org = this.#org(request);
    await this.models.save(org, model);
    await this.audit.record(org, request.caller?.label ?? "", {
      tool: "model",
      target: model.key,
      decision: "saved",
      detail: `${model.model} @ ${model.baseUrl}${model.isDefault ? " (default)" : ""}${model.enabled ? "" : " (disabled)"}`,
    });
  }

  @Delete("admin/models/:key")
  @HttpCode(204)
  @UseGuards(CapabilityGuard)
  @RequireCapability("models.manage")
  async removeModel(@Req() request: WithCaller, @Param("key") key: string): Promise<void> {
    const org = this.#org(request);
    if (!(await this.models.remove(org, key))) {
      throw new ApiError(404, "not_found", "No such model.");
    }
    await this.audit.record(org, request.caller?.label ?? "", {
      tool: "model",
      target: key,
      decision: "removed",
    });
  }

  /** Sends one tiny request to a model as configured (saved or not) and reports the outcome. */
  @Post("admin/models/test")
  @UseGuards(CapabilityGuard)
  @RequireCapability("models.manage")
  async testModel(
    @Req() request: WithCaller,
    @Body() body: unknown,
  ): Promise<{ ok: boolean; status?: number; ms: number; message: string }> {
    const model = validModel(body);
    const result = await this.llm.test(model);
    await this.audit.record(this.#org(request), request.caller?.label ?? "", {
      tool: "model",
      target: model.key,
      decision: result.ok ? "tested" : "test_failed",
      detail: result.message.slice(0, 300),
    });
    return result;
  }

  /** Use and cost per model, for the console. */
  @Get("admin/usage/models")
  @UseGuards(CapabilityGuard)
  @RequireCapability("console.read")
  costs(
    @Req() request: WithCaller,
    @Query() query: Record<string, string | undefined>,
  ): Promise<ModelCost[]> {
    return this.llm.costs(this.#org(request), Number(query.days) || 30, Date.now());
  }

  /** Use and cost per project, for the console. */
  @Get("admin/usage/projects")
  @UseGuards(CapabilityGuard)
  @RequireCapability("console.read")
  byProject(
    @Req() request: WithCaller,
    @Query() query: Record<string, string | undefined>,
  ): Promise<ProjectUsage[]> {
    return this.llm.byProject(this.#org(request), Number(query.days) || 30, Date.now());
  }

  /** Relayed use per day, for the console's trend strip. */
  @Get("admin/usage/trend")
  @UseGuards(CapabilityGuard)
  @RequireCapability("console.read")
  trend(
    @Req() request: WithCaller,
    @Query() query: Record<string, string | undefined>,
  ): Promise<UsageDay[]> {
    return this.llm.trend(this.#org(request), Number(query.days) || 30, Date.now());
  }

  /** Adoption and protection picture for the console (FR-AD-04). */
  @Get("admin/usage/adoption")
  @UseGuards(CapabilityGuard)
  @RequireCapability("console.read")
  adoption(
    @Req() request: WithCaller,
    @Query() query: Record<string, string | undefined>,
  ): Promise<AdoptionStats> {
    return this.llm.adoption(this.#org(request), Number(query.days) || 30, Date.now());
  }

  #org(request: WithCaller): string {
    if (request.caller === undefined) throw new ApiError(401, "unauthorized", "Sign in first.");
    return request.caller.org;
  }

  /** What each person has used, for the console. */
  @Get("admin/usage")
  @UseGuards(CapabilityGuard)
  @RequireCapability("console.read")
  usage(
    @Req() request: WithCaller,
    @Query() query: Record<string, string | undefined>,
  ): Promise<ModelUsage[]> {
    if (request.caller === undefined) {
      throw new ApiError(401, "unauthorized", "Sign in first.");
    }
    return this.llm.usage(request.caller.org, Number(query.days) || 30, Date.now());
  }
}
