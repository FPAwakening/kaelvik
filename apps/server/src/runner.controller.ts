import type { HandoffFile } from "@kaelvik/agent-runtime";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { ALL_CAPABILITIES } from "./capabilities.js";
import { ApiError } from "./errors.js";
import { CapabilityGuard, RequireCapability, UserGuard, type WithCaller } from "./guards.js";
import { RunnerError, RunnerService, type RunnerTask } from "./runner.service.js";
import { type RunnerSchedule, SchedulerService } from "./scheduler.service.js";

/** The structured submit field is the only source of submission power (ADR 0018). */
function submitOf(given: { submit?: unknown } | null): { base: string; title: string } | undefined {
  if (typeof given?.submit !== "object" || given.submit === null) return undefined;
  const body = given.submit as { base?: unknown; title?: unknown };
  return {
    base: typeof body.base === "string" ? body.base.trim() : "",
    title: typeof body.title === "string" ? body.title.trim() : "",
  };
}

/**
 * One-shot unattended agent tasks (ADR 0012): administrators create them,
 * watch their lifecycle and read the final answer. The prompt is write-only
 * over the API — it is never returned once accepted.
 */
@Controller("v1/admin/runner/tasks")
@UseGuards(CapabilityGuard)
@RequireCapability("runner.manage")
export class RunnerController {
  constructor(
    @Inject(RunnerService) private readonly runner: RunnerService,
    @Inject(SchedulerService) private readonly scheduler: SchedulerService,
  ) {}

  #caller(request: WithCaller): NonNullable<WithCaller["caller"]> {
    if (request.caller === undefined) throw new ApiError(401, "unauthorized", "Sign in first.");
    return request.caller;
  }

  #turn(error: unknown): never {
    if (error instanceof RunnerError) {
      throw new ApiError(error.status, "runner_refused", error.message);
    }
    throw error;
  }

  @Post()
  async create(@Req() request: WithCaller, @Body() body: unknown): Promise<RunnerTask> {
    const caller = this.#caller(request);
    if (caller.user === undefined) {
      throw new ApiError(
        403,
        "runner_needs_member",
        "Runner tasks run in a member's name; the emergency administrator has none.",
      );
    }
    const given = body as {
      repo?: unknown;
      prompt?: unknown;
      submit?: { base?: unknown; title?: unknown } | unknown;
      assignee?: unknown;
    } | null;
    // The power to submit comes only from this structured field (ADR 0018): words in
    // the prompt itself — "push", "open a PR" — mean nothing.
    try {
      return await this.runner.create(
        caller.org,
        caller.user,
        typeof given?.repo === "string" ? given.repo.trim().toLowerCase() : "",
        typeof given?.prompt === "string" ? given.prompt : "",
        undefined,
        submitOf(given),
        typeof given?.assignee === "string" ? given.assignee : undefined,
      );
    } catch (error) {
      this.#turn(error);
    }
  }

  /** ADR 0018: the machine-readable submission record of a task, when it has one. */
  @Get(":id/submission")
  async submission(@Req() request: WithCaller, @Param("id") id: string) {
    const caller = this.#caller(request);
    const submission = await this.runner.submission(caller.org, id);
    if (submission === undefined) {
      throw new ApiError(404, "no_submission", "This task has no submission.");
    }
    return submission;
  }

  @Get()
  list(
    @Req() request: WithCaller,
    @Query("limit") limit: string | undefined,
  ): Promise<RunnerTask[]> {
    const caller = this.#caller(request);
    return this.runner.list(caller.org, Number(limit) || 100);
  }

  @Get(":id")
  async get(@Req() request: WithCaller, @Param("id") id: string): Promise<RunnerTask> {
    const caller = this.#caller(request);
    const task = await this.runner.get(caller.org, id);
    if (task === undefined) throw new ApiError(404, "no_such_task", "No such task.");
    return task;
  }

  /** The final answer of a finished task. Only metadata is in the database; this comes from its file. */
  @Get(":id/result")
  async result(@Req() request: WithCaller, @Param("id") id: string): Promise<{ result: string }> {
    const caller = this.#caller(request);
    const result = await this.runner.result(caller.org, id);
    if (result === undefined) {
      throw new ApiError(404, "no_result", "The task has no result yet, or it failed.");
    }
    return { result };
  }

  /** Assigns responsibility for a task, or clears it with a null assignee (ADR 0066). */
  @Post(":id/assign")
  @HttpCode(200)
  async assign(
    @Req() request: WithCaller,
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<RunnerTask> {
    const caller = this.#caller(request);
    const { assignee } = (body ?? {}) as { assignee?: unknown };
    if (assignee !== null && typeof assignee !== "string") {
      throw new ApiError(400, "invalid_request", "assignee must be a member id, login, or null");
    }
    const actor = caller.user ?? {
      id: "",
      login: caller.label,
      name: caller.label,
      role: "admin" as const,
      capabilities: [...ALL_CAPABILITIES],
    };
    try {
      const task = await this.runner.assign(caller.org, id, actor, assignee ?? null);
      if (task === undefined) throw new ApiError(404, "no_such_task", "No such task.");
      return task;
    } catch (error) {
      this.#turn(error);
    }
  }

  @Post(":id/cancel")
  @HttpCode(204)
  async cancel(@Req() request: WithCaller, @Param("id") id: string): Promise<void> {
    const caller = this.#caller(request);
    if (!(await this.runner.cancel(caller.org, id, caller.label))) {
      throw new ApiError(409, "not_cancellable", "Only a task still in flight can be cancelled.");
    }
  }
  /** Recurring triggers (ADR 0013). */
  @Get("schedules")
  schedules(@Req() request: WithCaller): Promise<RunnerSchedule[]> {
    const caller = this.#caller(request);
    return this.scheduler.list(caller.org);
  }

  @Post("schedules")
  async createSchedule(@Req() request: WithCaller, @Body() body: unknown): Promise<RunnerSchedule> {
    const caller = this.#caller(request);
    if (caller.user === undefined) {
      throw new ApiError(
        403,
        "runner_needs_member",
        "Runner schedules run in a member's name; the emergency administrator has none.",
      );
    }
    const given = body as {
      repo?: unknown;
      prompt?: unknown;
      cron?: unknown;
      submit?: unknown;
    } | null;
    try {
      return await this.scheduler.create(
        caller.org,
        caller.user,
        typeof given?.repo === "string" ? given.repo.trim().toLowerCase() : "",
        typeof given?.prompt === "string" ? given.prompt : "",
        typeof given?.cron === "string" ? given.cron : "",
        submitOf(given),
      );
    } catch (error) {
      this.#turn(error);
    }
  }

  @Post("schedules/:id/pause")
  @HttpCode(204)
  async pauseSchedule(@Req() request: WithCaller, @Param("id") id: string): Promise<void> {
    const caller = this.#caller(request);
    if (!(await this.scheduler.setEnabled(caller.org, id, false, caller.label))) {
      throw new ApiError(404, "no_such_schedule", "No such schedule.");
    }
  }

  @Post("schedules/:id/resume")
  @HttpCode(204)
  async resumeSchedule(@Req() request: WithCaller, @Param("id") id: string): Promise<void> {
    const caller = this.#caller(request);
    if (!(await this.scheduler.setEnabled(caller.org, id, true, caller.label))) {
      throw new ApiError(404, "no_such_schedule", "No such schedule.");
    }
  }

  @Post("schedules/:id/remove")
  @HttpCode(204)
  async removeSchedule(@Req() request: WithCaller, @Param("id") id: string): Promise<void> {
    const caller = this.#caller(request);
    if (!(await this.scheduler.remove(caller.org, id, caller.label))) {
      throw new ApiError(404, "no_such_schedule", "No such schedule.");
    }
  }
}

/**
 * The member-facing half of assignment (ADR 0066): a creator who is not an
 * administrator may still assign their own task here. The service re-checks
 * creator/admin authority; this guard only establishes who is asking.
 */
@Controller("v1/runner/tasks")
@UseGuards(UserGuard)
export class RunnerAssignmentController {
  constructor(@Inject(RunnerService) private readonly runner: RunnerService) {}

  /** Terminal tasks the signed-in member may take over (ADR 0068). */
  @Get()
  takeovers(@Req() request: WithCaller): Promise<RunnerTask[]> {
    if (request.caller?.user === undefined)
      throw new ApiError(401, "unauthorized", "Sign in first.");
    return this.runner.takeovers(request.caller.org, request.caller.user);
  }

  @Post(":id/assign")
  @HttpCode(200)
  async assign(
    @Req() request: WithCaller,
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<RunnerTask> {
    if (request.caller?.user === undefined)
      throw new ApiError(401, "unauthorized", "Sign in first.");
    const { assignee } = (body ?? {}) as { assignee?: unknown };
    if (assignee !== null && typeof assignee !== "string") {
      throw new ApiError(400, "invalid_request", "assignee must be a member id, login, or null");
    }
    try {
      const task = await this.runner.assign(
        request.caller.org,
        id,
        request.caller.user,
        assignee ?? null,
      );
      if (task === undefined) throw new ApiError(404, "no_such_task", "No such task.");
      return task;
    } catch (error) {
      if (error instanceof RunnerError) {
        throw new ApiError(error.status, "runner_refused", error.message);
      }
      throw error;
    }
  }

  /** ADR 0068: a terminal task's frozen workspace, packed as a handoff for the responsible member. */
  @Post(":id/takeover")
  @HttpCode(200)
  async takeover(@Req() request: WithCaller, @Param("id") id: string): Promise<HandoffFile> {
    if (request.caller?.user === undefined)
      throw new ApiError(401, "unauthorized", "Sign in first.");
    try {
      const handoff = await this.runner.takeover(request.caller.org, id, request.caller.user);
      if (handoff === undefined) throw new ApiError(404, "no_such_task", "No such task.");
      return handoff;
    } catch (error) {
      if (error instanceof RunnerError) {
        throw new ApiError(error.status, "runner_refused", error.message);
      }
      throw error;
    }
  }
}
