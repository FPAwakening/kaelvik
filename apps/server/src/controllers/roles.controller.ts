import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import { AuditService } from "../audit.service.js";
import { ApiError } from "../errors.js";
import { CapabilityGuard, RequireCapability, type WithCaller } from "../guards.js";
import { type OrgRole, RoleError, type RoleGrant, RolesService } from "../roles.service.js";
import { caller } from "./shared.js";

/**
 * Custom roles, built-in role preset instantiation, three-duty separation and
 * time-bounded capability grants (ADR 0081, FR-AC-01/08/09/10).
 */
@Controller("v1/admin")
@UseGuards(CapabilityGuard)
@RequireCapability("members.manage")
export class RolesController {
  constructor(
    @Inject(RolesService) private readonly roles: RolesService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  async #run<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof RoleError) {
        const status = error.code === "no_such_role" || error.code === "no_such_member" ? 404 : 409;
        throw new ApiError(status, error.code, error.message);
      }
      throw error;
    }
  }

  @Get("roles")
  async listRoles(@Req() request: WithCaller): Promise<{ roles: OrgRole[] }> {
    return { roles: await this.roles.roles(caller(request).org) };
  }

  @Post("roles")
  async createRole(@Req() request: WithCaller, @Body() body: unknown): Promise<OrgRole> {
    const given = (body ?? {}) as {
      name?: unknown;
      basedOn?: unknown;
      capabilities?: unknown;
    };
    if (typeof given.name !== "string") {
      throw new ApiError(400, "invalid_name", "name is required");
    }
    const { org, label } = caller(request);
    const created = await this.#run(() =>
      this.roles.createRole(
        org,
        {
          name: given.name as string,
          ...(typeof given.basedOn === "string" ? { basedOn: given.basedOn } : {}),
          capabilities: Array.isArray(given.capabilities) ? (given.capabilities as string[]) : [],
        },
        label,
      ),
    );
    await this.audit.record(org, label, {
      tool: "member",
      target: `role:${created.name}`,
      decision: "saved",
      detail: created.capabilities.join(","),
    });
    return created;
  }

  @Patch("roles/:id")
  async updateRole(
    @Req() request: WithCaller,
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<OrgRole> {
    const given = (body ?? {}) as { name?: unknown; capabilities?: unknown };
    const { org, label } = caller(request);
    const updated = await this.#run(() =>
      this.roles.updateRole(org, id, {
        ...(typeof given.name === "string" ? { name: given.name } : {}),
        ...(Array.isArray(given.capabilities)
          ? { capabilities: given.capabilities as string[] }
          : {}),
      }),
    );
    if (updated === undefined) {
      throw new ApiError(404, "no_such_role", "No such role in this organization.");
    }
    await this.audit.record(org, label, {
      tool: "member",
      target: `role:${updated.name}`,
      decision: "edited",
      detail: updated.capabilities.join(","),
    });
    return updated;
  }

  @Delete("roles/:id")
  @HttpCode(204)
  async removeRole(@Req() request: WithCaller, @Param("id") id: string): Promise<void> {
    const { org, label } = caller(request);
    const removed = await this.roles.deleteRole(org, id);
    if (!removed) throw new ApiError(404, "no_such_role", "No such role in this organization.");
    await this.audit.record(org, label, {
      tool: "member",
      target: `role:${id}`,
      decision: "removed",
    });
  }

  @Get("grants")
  async listGrants(@Req() request: WithCaller): Promise<{ grants: RoleGrant[] }> {
    return { grants: await this.roles.grants(caller(request).org) };
  }

  @Post("grants")
  async createGrant(@Req() request: WithCaller, @Body() body: unknown): Promise<RoleGrant> {
    const given = (body ?? {}) as {
      user?: unknown;
      roleId?: unknown;
      expiresAt?: unknown;
      note?: unknown;
    };
    if (typeof given.user !== "string" || typeof given.roleId !== "string") {
      throw new ApiError(400, "invalid_request", "user and roleId are required");
    }
    const { org, label } = caller(request);
    const grant = await this.#run(() =>
      this.roles.grant(
        org,
        {
          user: given.user as string,
          roleId: given.roleId as string,
          ...(typeof given.expiresAt === "number" || typeof given.expiresAt === "string"
            ? { expiresAt: given.expiresAt }
            : {}),
          ...(typeof given.note === "string" ? { note: given.note } : {}),
        },
        label,
      ),
    );
    await this.audit.record(org, label, {
      tool: "member",
      target: grant.login,
      decision: "role",
      detail: `grant:${grant.roleName}${grant.expiresAt === null ? "" : ` until ${grant.expiresAt}`}`,
    });
    return grant;
  }

  @Delete("grants/:id")
  @HttpCode(204)
  async revokeGrant(@Req() request: WithCaller, @Param("id") id: string): Promise<void> {
    const { org, label } = caller(request);
    const revoked = await this.roles.revoke(org, id);
    if (!revoked) throw new ApiError(404, "no_such_grant", "No active grant with that id.");
    await this.audit.record(org, label, {
      tool: "member",
      target: `grant:${id}`,
      decision: "removed",
    });
  }
}
