import type { Project, ProjectRole } from "@kaelvik/protocol";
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
  Req,
  UseGuards,
} from "@nestjs/common";
import { AuditService } from "../audit.service.js";
import { ApiError } from "../errors.js";
import { CapabilityGuard, RequireCapability, type WithCaller } from "../guards.js";
import { PolicyService } from "../policy.service.js";
import { ProjectError, ProjectsService } from "../projects.service.js";
import { caller } from "./shared.js";

@Controller("v1/admin/projects")
@UseGuards(CapabilityGuard)
@RequireCapability("projects.manage")
export class ProjectsController {
  constructor(
    @Inject(ProjectsService) private readonly projects: ProjectsService,
    @Inject(PolicyService) private readonly policy: PolicyService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  @Get()
  list(@Req() request: WithCaller): Promise<Project[]> {
    return this.projects.list(caller(request).org);
  }

  /** Registers a repository as a project. From then on only its members may have the agent work in it. */
  @Post()
  @HttpCode(201)
  async create(@Req() request: WithCaller, @Body() body: unknown): Promise<{ id: string }> {
    const { key, name } = (body ?? {}) as { key?: unknown; name?: unknown };
    if (typeof key !== "string") {
      throw new ApiError(400, "invalid_request", "key is required");
    }
    const { org, label } = caller(request);
    // Roles reach desktops inside the signed policy. With none published there is nothing to carry them,
    // and a project would look restricted here while being open everywhere.
    if ((await this.policy.versions(org, 1)).length === 0) {
      throw new ApiError(
        409,
        "no_policy",
        "Publish a policy first; project roles are delivered with it.",
      );
    }
    const { restricted, submitApproval } = (body ?? {}) as {
      restricted?: unknown;
      submitApproval?: unknown;
    };
    const id = await this.#changing(() =>
      this.projects.create(
        org,
        key,
        typeof name === "string" ? name : "",
        restricted === true,
        submitApproval === true,
      ),
    );
    await this.audit.record(org, label, {
      tool: "project",
      target: key.toLowerCase(),
      decision: restricted === true ? "created restricted" : "created",
      detail: submitApproval === true ? "submit needs approval" : "",
    });
    return { id };
  }

  /** Marks a project restricted or open again, its submissions as needing approval, or its daily budget. */
  @Put(":id")
  @HttpCode(204)
  async restrict(
    @Req() request: WithCaller,
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<void> {
    const { restricted, submitApproval, dailyTokens } = (body ?? {}) as {
      restricted?: unknown;
      submitApproval?: unknown;
      dailyTokens?: unknown;
    };
    const { org, label } = caller(request);
    let key: string;
    if (dailyTokens !== undefined) {
      if (
        typeof dailyTokens !== "number" ||
        !Number.isInteger(dailyTokens) ||
        dailyTokens < 0 ||
        dailyTokens > 1_000_000_000
      ) {
        throw new ApiError(400, "invalid_request", "dailyTokens must be a non-negative integer");
      }
      key = await this.#changing(() => this.projects.setDailyTokens(org, id, dailyTokens));
      await this.audit.record(org, label, {
        tool: "project",
        target: key,
        decision: "daily tokens",
        detail: dailyTokens === 0 ? "uncapped" : String(dailyTokens),
      });
    }
    if (submitApproval !== undefined) {
      key = await this.#changing(() =>
        this.projects.setSubmitApproval(org, id, submitApproval === true),
      );
      await this.audit.record(org, label, {
        tool: "project",
        target: key,
        decision: submitApproval === true ? "submit approval on" : "submit approval off",
      });
    }
    if (restricted !== undefined) {
      key = await this.#changing(() => this.projects.setRestricted(org, id, restricted === true));
      await this.audit.record(org, label, {
        tool: "project",
        target: key,
        decision: restricted === true ? "restricted" : "unrestricted",
      });
    }
    if (restricted === undefined && submitApproval === undefined && dailyTokens === undefined) {
      throw new ApiError(400, "invalid_request", "Nothing to change.");
    }
  }

  @Delete(":id")
  @HttpCode(204)
  async remove(@Req() request: WithCaller, @Param("id") id: string): Promise<void> {
    const { org, label } = caller(request);
    const key = await this.#changing(() => this.projects.remove(org, id));
    await this.audit.record(org, label, { tool: "project", target: key, decision: "removed" });
  }

  /** Gives a member a role in the project; with no role, takes them out of it. */
  @Post(":id/members")
  @HttpCode(204)
  async member(
    @Req() request: WithCaller,
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<void> {
    const { userId, role } = (body ?? {}) as { userId?: unknown; role?: unknown };
    if (
      typeof userId !== "string" ||
      (role !== undefined && role !== null && typeof role !== "string")
    ) {
      throw new ApiError(400, "invalid_request", "userId is required");
    }
    const { org, label } = caller(request);
    const changed = await this.#changing(() =>
      this.projects.setMember(org, id, userId, (role ?? undefined) as ProjectRole | undefined),
    );
    await this.audit.record(org, label, {
      tool: "project",
      target: `${changed.key} ${changed.login}`,
      decision: role ? "role" : "removed",
      detail: typeof role === "string" ? role : "",
    });
  }

  async #changing<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ProjectError) {
        throw new ApiError(409, error.code, error.message);
      }
      throw error;
    }
  }
}

/** Requests that wait for another member's go-ahead, and who may decide them. */
