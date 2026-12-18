import type { Invitation, Member } from "@kaelvik/protocol";
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Req,
  UseGuards,
} from "@nestjs/common";
import { AuditService } from "../audit.service.js";
import { AuthService, MembershipError } from "../auth.service.js";
import { ApiError } from "../errors.js";
import { FeishuService } from "../feishu.service.js";
import { CapabilityGuard, RequireCapability, type WithCaller } from "../guards.js";
import { caller } from "./shared.js";

@Controller("v1/admin")
@UseGuards(CapabilityGuard)
@RequireCapability("members.manage")
export class MembersController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  @Get("members")
  list(@Req() request: WithCaller): Promise<{ members: Member[]; invitations: Invitation[] }> {
    return this.auth.members(caller(request).org);
  }

  /** Creates a local username + password account directly in the directory. */
  @Post("accounts")
  @HttpCode(201)
  async createAccount(@Req() request: WithCaller, @Body() body: unknown): Promise<Member> {
    const { login, name, password, role, department } = (body ?? {}) as {
      login?: unknown;
      name?: unknown;
      password?: unknown;
      role?: unknown;
      department?: unknown;
    };
    if (
      typeof login !== "string" ||
      typeof password !== "string" ||
      (role !== "admin" && role !== "member")
    ) {
      throw new ApiError(400, "invalid_request", "login, password and role are required");
    }
    const { org, label } = caller(request);
    const created = await this.#changing(() =>
      this.auth.createLocalAccount(org, {
        login,
        ...(typeof name === "string" ? { name } : {}),
        password,
        role,
        ...(typeof department === "string" ? { department } : {}),
      }),
    );
    await this.audit.record(org, label, {
      tool: "member",
      target: created.login.toLowerCase(),
      decision: "created",
      detail: `local:${created.role}`,
    });
    return created;
  }

  /** Replaces a local account's password and revokes its active sessions. */
  @Post("members/:id/password")
  @HttpCode(204)
  async resetPassword(
    @Req() request: WithCaller,
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<void> {
    const { password } = (body ?? {}) as { password?: unknown };
    if (typeof password !== "string") {
      throw new ApiError(400, "invalid_request", "password is required");
    }
    const { org, label } = caller(request);
    const login = await this.#changing(() => this.auth.resetLocalPassword(org, id, password));
    await this.audit.record(org, label, {
      tool: "member",
      target: login,
      decision: "password_reset",
    });
  }

  /** Lets someone join, by their sign-in name, the first time they sign in. */
  @Post("invitations")
  @HttpCode(204)
  async invite(@Req() request: WithCaller, @Body() body: unknown): Promise<void> {
    const { login, role } = (body ?? {}) as { login?: unknown; role?: unknown };
    if (typeof login !== "string" || (role !== "admin" && role !== "member")) {
      throw new ApiError(400, "invalid_request", "login and role are required");
    }
    const { org, label } = caller(request);
    await this.#changing(() => this.auth.invite(org, login, role, label));
    await this.audit.record(org, label, {
      tool: "member",
      target: login.trim().toLowerCase(),
      decision: "invited",
      detail: role,
    });
  }

  @Delete("invitations/:login")
  @HttpCode(204)
  async uninvite(@Req() request: WithCaller, @Param("login") login: string): Promise<void> {
    const { org, label } = caller(request);
    await this.auth.uninvite(org, login);
    await this.audit.record(org, label, { tool: "member", target: login, decision: "uninvited" });
  }

  /** Changes a member's role, or disables or re-enables them. */
  @Post("members/:id")
  @HttpCode(204)
  async update(
    @Req() request: WithCaller,
    @Param("id") id: string,
    @Body() body: unknown,
  ): Promise<void> {
    const { name, role, status, department, feishuOpenId, wecomUserId, dingtalkUserId } = (body ??
      {}) as {
      name?: unknown;
      role?: unknown;
      status?: unknown;
      department?: unknown;
      feishuOpenId?: unknown;
      wecomUserId?: unknown;
      dingtalkUserId?: unknown;
    };
    const change = {
      ...(typeof name === "string" && name.trim().length > 0 && name.length <= 100
        ? { name: name.trim() }
        : {}),
      ...(role === "admin" || role === "member" ? { role } : {}),
      ...(status === "active" || status === "disabled" ? { status } : {}),
      ...(typeof department === "string" && department.length <= 100 ? { department } : {}),
      ...(FeishuService.validOpenId(feishuOpenId)
        ? { feishuOpenId }
        : feishuOpenId === null
          ? { feishuOpenId: null }
          : {}),
      ...(typeof wecomUserId === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(wecomUserId)
        ? { wecomUserId }
        : wecomUserId === null
          ? { wecomUserId: null }
          : {}),
      ...(typeof dingtalkUserId === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(dingtalkUserId)
        ? { dingtalkUserId }
        : dingtalkUserId === null
          ? { dingtalkUserId: null }
          : {}),
    } as {
      name?: string;
      role?: "admin" | "member";
      status?: "active" | "disabled";
      department?: string;
      feishuOpenId?: string | null;
      wecomUserId?: string | null;
      dingtalkUserId?: string | null;
    };
    if (
      change.name === undefined &&
      change.role === undefined &&
      change.status === undefined &&
      change.department === undefined &&
      change.feishuOpenId === undefined &&
      change.wecomUserId === undefined &&
      change.dingtalkUserId === undefined
    ) {
      throw new ApiError(
        400,
        "invalid_request",
        "role, status, department or an IM identity is required",
      );
    }
    const { org, label, user } = caller(request);
    const login = await this.#changing(() => this.auth.update(org, id, change, user?.id));
    await this.audit.record(org, label, {
      tool: "member",
      target: login,
      decision: change.status ?? "role",
      detail: change.role ?? "",
    });
  }

  /** Every registered device and who it belongs to. */
  @Get("devices")
  devices(@Req() request: WithCaller) {
    return this.auth.devicesList(caller(request).org);
  }

  /** Revokes a device: its sessions die at once and it may not sign back in. */
  @Post("devices/:id/revoke")
  @HttpCode(204)
  async revokeDevice(@Req() request: WithCaller, @Param("id") id: string): Promise<void> {
    const { org, label } = caller(request);
    const target = await this.#changing(() => this.auth.revokeDevice(org, id));
    await this.audit.record(org, label, { tool: "device", target, decision: "revoked" });
  }

  /** Ends every live session of a member: their next call is turned away at the token check. */
  @Post("members/:id/signout")
  @HttpCode(204)
  async signOut(@Req() request: WithCaller, @Param("id") id: string): Promise<void> {
    const { org, label, user } = caller(request);
    const login = await this.#changing(() => this.auth.signOutUser(org, id, user?.id));
    await this.audit.record(org, label, {
      tool: "member",
      target: login,
      decision: "signed_out",
    });
  }

  /** Runs a membership change, turning a refusal into a response the console can show. */
  async #changing<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof MembershipError) {
        throw new ApiError(409, error.code, error.message);
      }
      throw error;
    }
  }
}
