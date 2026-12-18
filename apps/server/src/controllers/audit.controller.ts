import { type AuditRecord, type AuditSummary, parseAuditUpload } from "@kaelvik/protocol";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { AuditService, auditQuery } from "../audit.service.js";
import { ApiError } from "../errors.js";
import { CapabilityGuard, RequireCapability, UserGuard, type WithCaller } from "../guards.js";
import { caller } from "./shared.js";

@Controller("v1")
export class AuditController {
  constructor(@Inject(AuditService) private readonly audit: AuditService) {}

  /** Takes a batch of records from a desktop. Sending the same batch again stores nothing twice. */
  @Post("audit/events")
  @HttpCode(200)
  @UseGuards(UserGuard)
  async upload(
    @Req() request: WithCaller,
    @Body() body: unknown,
  ): Promise<{ accepted: number; duplicates: number }> {
    const upload = parseAuditUpload(body);
    if (typeof upload === "string") {
      throw new ApiError(400, "invalid_audit", upload);
    }
    const resolved = caller(request);
    const { org, user } = resolved;
    if (user === undefined) {
      throw new ApiError(401, "unauthorized", "Sign in first.");
    }
    return this.audit.append(org, user, upload, upload.events, resolved.deviceKey);
  }

  @Get("admin/audit/events")
  @UseGuards(CapabilityGuard)
  @RequireCapability("audit.read")
  async list(
    @Req() request: WithCaller,
    @Query() query: Record<string, string | undefined>,
  ): Promise<{ events: AuditRecord[]; next: number | undefined }> {
    const before = Number(query.before);
    const after = Number(query.after);
    const oldestFirst = query.order === "asc";
    const filter = auditQuery(query);
    const { org, label } = caller(request);
    // Reading the audit is itself audited: who looked, and at what slice. Pure
    // pagination of a result already being read is not recorded again - the
    // cursor parameters (before/after) are what distinguish that from a new
    // question, and the chain would otherwise grow one record per scroll.
    const paging =
      (Number.isSafeInteger(before) && before > 0) ||
      (oldestFirst && Number.isSafeInteger(after) && after > 0);
    const result = await this.audit.list(org, {
      limit: Number(query.limit) || 50,
      ...(Number.isSafeInteger(before) && before > 0 ? { before } : {}),
      ...(oldestFirst && Number.isSafeInteger(after) && after > 0 ? { after } : {}),
      ...(oldestFirst ? { oldestFirst } : {}),
      ...filter,
    });
    if (!paging) {
      const what = (
        [
          ["actor", filter.actor],
          ["decision", filter.decision],
          ["tool", filter.tool],
          ["project", filter.project],
          ["device", filter.device],
          ["log", filter.log],
          ["text", filter.text],
          ["since", filter.since],
          ["until", filter.until],
        ] as const
      )
        .filter(([, value]) => value !== undefined)
        .map(([name, value]) => `${name}=${value}`)
        .join(" ");
      // Recorded after the listing, so a view never contains its own record;
      // the next one sees it, which is what keeps the chain honest.
      await this.audit.record(org, label, {
        tool: "audit",
        target: "events",
        decision: "viewed",
        detail: what,
      });
    }
    return result;
  }

  /** Counts over the slice the filters name; the event listing that accompanies it already records the read. */
  @Get("admin/audit/summary")
  @UseGuards(CapabilityGuard)
  @RequireCapability("audit.read")
  summary(
    @Req() request: WithCaller,
    @Query() query: Record<string, string | undefined>,
  ): Promise<AuditSummary> {
    const { org } = caller(request);
    return this.audit.summary(org, auditQuery(query));
  }

  /** Recomputes the chain of records and says whether any has been altered or removed. */
  @Get("admin/audit/verify")
  @UseGuards(CapabilityGuard)
  @RequireCapability("audit.read")
  async verify(
    @Req() request: WithCaller,
  ): Promise<{ ok: boolean; count: number; brokenAt?: number }> {
    const { org, label } = caller(request);
    const result = await this.audit.verify(org);
    // Verifying the chain is part of watching over it, so it is in the chain too.
    await this.audit.record(org, label, {
      tool: "audit",
      target: "chain",
      decision: "verified",
      detail: result.ok ? `${result.count} records intact` : `broken at ${result.brokenAt}`,
    });
    return result;
  }
}
