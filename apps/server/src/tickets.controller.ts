import { Body, Controller, Get, HttpCode, Inject, Post, Req, UseGuards } from "@nestjs/common";
import { ApiError } from "./errors.js";
import { GitHostError } from "./github-app.js";
import { CapabilityGuard, RequireCapability, type WithCaller } from "./guards.js";
import { RunnerError, type RunnerTask } from "./runner.service.js";
import type { Ticket } from "./tickets.js";
import { TicketsService } from "./tickets.service.js";

/**
 * FR-GIT-06: the console's ticket view — what the configured source lists,
 * and starting an unattended task from a ticket. `runner.manage` governs it
 * because what it creates is a runner task in the caller's name.
 */
@Controller("v1/admin/tickets")
@UseGuards(CapabilityGuard)
@RequireCapability("runner.manage")
export class TicketsController {
  constructor(@Inject(TicketsService) private readonly tickets: TicketsService) {}

  #caller(request: WithCaller): NonNullable<WithCaller["caller"]> {
    if (request.caller === undefined) throw new ApiError(401, "unauthorized", "Sign in first.");
    return request.caller;
  }

  #turn(error: unknown): never {
    if (error instanceof ApiError) throw error;
    if (error instanceof RunnerError) {
      throw new ApiError(error.status, "runner_refused", error.message);
    }
    if (error instanceof GitHostError) {
      throw new ApiError(error.status, "tickets_refused", error.message, error.status >= 500);
    }
    throw new ApiError(502, "tickets_unreachable", (error as Error).message, true);
  }

  @Get()
  async list(@Req() request: WithCaller): Promise<{ configured: boolean; tickets: Ticket[] }> {
    this.#caller(request);
    try {
      return { configured: this.tickets.configured, tickets: await this.tickets.list() };
    } catch (error) {
      this.#turn(error);
    }
  }

  /** Starts an unattended task seeded from one ticket; submit power still comes only from the structured field. */
  @Post("run")
  @HttpCode(200)
  async run(@Req() request: WithCaller, @Body() body: unknown): Promise<RunnerTask> {
    const caller = this.#caller(request);
    if (caller.user === undefined) {
      throw new ApiError(
        403,
        "runner_needs_member",
        "Ticket tasks run in a member's name; the emergency administrator has none.",
      );
    }
    const given = (body ?? {}) as {
      key?: unknown;
      repo?: unknown;
      submit?: { base?: unknown; title?: unknown } | unknown;
    };
    if (typeof given.key !== "string" || given.key.trim() === "") {
      throw new ApiError(400, "invalid_request", "key is required");
    }
    const submit =
      typeof given.submit !== "object" || given.submit === null
        ? undefined
        : {
            base:
              typeof (given.submit as { base?: unknown }).base === "string"
                ? ((given.submit as { base: string }).base.trim() as string)
                : "",
            title:
              typeof (given.submit as { title?: unknown }).title === "string"
                ? ((given.submit as { title: string }).title.trim() as string)
                : "",
          };
    try {
      return await this.tickets.run(
        caller.org,
        caller.user,
        given.key.trim(),
        typeof given.repo === "string" ? given.repo.trim().toLowerCase() : "",
        submit,
      );
    } catch (error) {
      this.#turn(error);
    }
  }
}
