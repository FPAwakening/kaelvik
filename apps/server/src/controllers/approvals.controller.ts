import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import { ApprovalError, ApprovalsService } from "../approvals.service.js";
import { AuditService } from "../audit.service.js";
import { ApiError } from "../errors.js";
import { CapabilityGuard, RequireCapability, UserGuard, type WithCaller } from "../guards.js";
import { caller } from "./shared.js";

const approvalErrorStatus = (error: ApprovalError): number => {
  if (error.code === "no_such_approval") return 404;
  if (
    [
      "own_request",
      "not_a_member",
      "approval_needs_admin",
      "not_assignee",
      "assignee_not_maintainer",
      "direct_decision",
    ].includes(error.code)
  ) {
    return 403;
  }
  return 409;
};

@Controller("v1")
export class ApprovalsController {
  constructor(
    @Inject(ApprovalsService) private readonly approvals: ApprovalsService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /** Requests the signed-in member either asked for or was assigned to shepherd. */
  @Get("approvals")
  @UseGuards(UserGuard)
  listMine(@Req() request: WithCaller) {
    const { org, user } = caller(request);
    if (user === undefined) throw new ApiError(401, "unauthorized", "Sign in first.");
    return this.approvals.listForUser(org, user.id);
  }

  /** The person who asked watches their request here until it is decided. */
  @Get("approvals/:id")
  @UseGuards(UserGuard)
  async get(@Req() request: WithCaller, @Param("id") id: string) {
    const { org, user } = caller(request);
    try {
      return await this.approvals.get(org, id, user?.id ?? "");
    } catch (error) {
      if (error instanceof ApprovalError) {
        throw new ApiError(404, error.code, error.message);
      }
      throw error;
    }
  }

  /** Open requests first, then the most recent decisions, for the console. */
  @Get("admin/approvals")
  @UseGuards(CapabilityGuard)
  @RequireCapability("approvals.decide")
  list(@Req() request: WithCaller) {
    return this.approvals.list(caller(request).org);
  }

  /** Approves or refuses an open request; deciding your own is refused. */
  @Post("admin/approvals/:id/decide")
  @UseGuards(CapabilityGuard)
  @RequireCapability("approvals.decide")
  @HttpCode(204)
  async decide(
    @Req() request: WithCaller,
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<void> {
    const { decision } = (body ?? {}) as { decision?: unknown };
    if (decision !== "approved" && decision !== "denied") {
      throw new ApiError(400, "invalid_request", "decision must be approved or denied");
    }
    const { org, label, user } = caller(request);
    let decided: Awaited<ReturnType<ApprovalsService["decide"]>>;
    try {
      decided = await this.approvals.decide(
        org,
        id,
        { id: user?.id ?? "", emergency: user === undefined },
        decision,
      );
    } catch (error) {
      if (error instanceof ApprovalError) {
        throw new ApiError(approvalErrorStatus(error), error.code, error.message);
      }
      throw error;
    }
    await this.audit.record(org, label, {
      tool: "approval",
      target: `${decided.kind} ${decided.target}`,
      decision,
      detail: `asked by ${decided.requester}`,
    });
  }

  /**
   * Member-facing decision path for an assigned maintainer. Administrators may
   * use it too; the service, not the route, is the authority for who may decide.
   */
  @Post("approvals/:id/decide")
  @UseGuards(UserGuard)
  @HttpCode(204)
  async decideAsMember(
    @Req() request: WithCaller,
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<void> {
    const { decision } = (body ?? {}) as { decision?: unknown };
    if (decision !== "approved" && decision !== "denied") {
      throw new ApiError(400, "invalid_request", "decision must be approved or denied");
    }
    const { org, label, user } = caller(request);
    if (user === undefined) throw new ApiError(401, "unauthorized", "Sign in first.");
    let decided: Awaited<ReturnType<ApprovalsService["decide"]>>;
    try {
      decided = await this.approvals.decide(org, id, { id: user.id }, decision);
    } catch (error) {
      if (error instanceof ApprovalError) {
        throw new ApiError(approvalErrorStatus(error), error.code, error.message);
      }
      throw error;
    }
    await this.audit.record(org, label, {
      tool: "approval",
      target: `${decided.kind} ${decided.target}`,
      decision,
      detail: `asked by ${decided.requester}`,
    });
  }

  /** Records the assigned non-maintainer's recommendation; the request remains pending. */
  @Post("approvals/:id/suggest")
  @UseGuards(UserGuard)
  @HttpCode(204)
  async suggest(@Req() request: WithCaller, @Param("id") id: string): Promise<void> {
    const { org, label, user } = caller(request);
    if (user === undefined) throw new ApiError(401, "unauthorized", "Sign in first.");
    let suggested: Awaited<ReturnType<ApprovalsService["suggest"]>>;
    try {
      suggested = await this.approvals.suggest(org, id, { id: user.id });
    } catch (error) {
      if (error instanceof ApprovalError) {
        throw new ApiError(approvalErrorStatus(error), error.code, error.message);
      }
      throw error;
    }
    await this.audit.record(org, label, {
      tool: "approval",
      target: `${suggested.kind} ${suggested.target}`,
      decision: "suggested",
      detail: `asked by ${suggested.requester}`,
    });
  }
}
