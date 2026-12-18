import type { AuthMethods, DeviceSignIn, DeviceSignInResult, SessionUser } from "@kaelvik/protocol";
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { AuditService } from "../audit.service.js";
import { AuthService, type DeviceInfo, MembershipError } from "../auth.service.js";
import { ApiError } from "../errors.js";
import { CallerChecks, presented, SESSION_COOKIE, UserGuard, type WithCaller } from "../guards.js";
import type { OidcIdentity, OrgChoice } from "../identity.js";
import { caller, type Reply } from "./shared.js";
import { OIDC_IDENTITY } from "./tokens.js";

function deviceInfoOf(given: unknown): DeviceInfo | undefined {
  if (typeof given !== "object" || given === null) return undefined;
  const { key, name, publicKey, proof } = given as {
    key?: unknown;
    name?: unknown;
    publicKey?: unknown;
    proof?: unknown;
  };
  // Legacy UUID keys are lowercase; fingerprint keys are base64url (ADR 0024).
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,100}$/.test(key)) return undefined;
  const bound =
    typeof publicKey === "string" &&
    /^[A-Za-z0-9_-]{20,200}$/.test(publicKey) &&
    typeof proof === "string" &&
    /^[A-Za-z0-9_-]{20,200}$/.test(proof);
  return {
    key,
    name: typeof name === "string" ? name.slice(0, 200) : key,
    ...(bound ? { publicKey: publicKey as string, proof: proof as string } : {}),
  };
}

/** The small page the OIDC callback answers with; the browser has done its job. */
function donePage(text: string): string {
  const safe = text.replace(/[&<>"]/g, (c) => `&#${c.codePointAt(0)};`);
  return `<!doctype html><meta charset="utf-8"><title>Kaelvik 登录</title><body style="font-family:system-ui;display:grid;place-items:center;min-height:80vh"><p style="font-size:18px">${safe}</p>`;
}

/**
 * The confirmation step every OIDC sign-in stops at. The code lives only on
 * the device that started the sign-in, so a correct entry ties the browser to
 * that device — a forwarded authorization link cannot sign anyone in. The
 * warning matters as much as the form: someone who never started a sign-in
 * should close the page, whatever the person who sent the link claims.
 */
function confirmPage(state: string, wrong?: { left: number }): string {
  const safe = state.replace(/[&<>"]/g, (c) => `&#${c.codePointAt(0)};`);
  const retry =
    wrong === undefined
      ? ""
      : `<p style="color:#b00">确认码不正确，还可再试 ${wrong.left} 次。</p>`;
  return `<!doctype html><meta charset="utf-8"><title>Kaelvik 登录</title><body style="font-family:system-ui;display:grid;place-items:center;min-height:80vh"><form method="post" action="/v1/auth/oidc/confirm" style="max-width:26em"><p style="font-size:18px">输入发起登录的设备上显示的确认码：</p>${retry}<input type="text" name="code" autocomplete="off" autocapitalize="characters" style="font-size:20px;padding:6px 10px;letter-spacing:2px" required><input type="hidden" name="state" value="${safe}"><button type="submit" style="margin-top:12px;font-size:16px;padding:6px 20px">确认</button><p style="color:#666;font-size:14px;margin-top:16px">确认码只显示在发起登录的那台设备上。如果不是您在自己的设备上发起的登录，请关闭此页——无论发链接的人怎么说，都不要输入对方给的码。</p></form>`;
}

/** The organization picker a multi-organization sign-in stops at (ADR 0079). */
function chooseOrgPage(state: string, orgs: OrgChoice[]): string {
  const options = orgs
    .map((org) => {
      const id = org.id.replace(/[&<>"]/g, (c) => `&#${c.codePointAt(0)};`);
      const label = `${org.name}（${org.slug}）`.replace(
        /[&<>"]/g,
        (c) => `&#${c.codePointAt(0)};`,
      );
      return `<label style="display:block;margin:8px 0"><input type="radio" name="org" value="${id}" required> ${label}</label>`;
    })
    .join("");
  const safe = state.replace(/[&<>"]/g, (c) => `&#${c.codePointAt(0)};`);
  return `<!doctype html><meta charset="utf-8"><title>Kaelvik 登录</title><body style="font-family:system-ui;display:grid;place-items:center;min-height:80vh"><form method="post" action="/v1/auth/oidc/org"><p style="font-size:18px">选择要登录的组织：</p>${options}<input type="hidden" name="state" value="${safe}"><button type="submit" style="margin-top:12px;font-size:16px;padding:6px 20px">继续</button></form>`;
}

@Controller("v1/auth")
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(OIDC_IDENTITY) private readonly oidc: OidcIdentity | undefined,
    @Inject(CallerChecks) private readonly checks: CallerChecks,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  /** Reports which sign-in channels the console should present. */
  @Get("methods")
  methods(): Promise<AuthMethods> {
    return this.auth.methods();
  }

  /** Resolves the console's session: a signed-in person or the emergency administrator token. */
  @Get("session")
  async consoleSession(@Req() request: WithCaller): Promise<SessionUser> {
    const resolved = await this.checks.resolveConsoleSession(request);
    return resolved.user;
  }

  /** Signs in with a local username + password account. */
  @Post("password")
  @HttpCode(200)
  async signInPassword(
    @Body() body: unknown,
    @Req() request: WithCaller,
    @Res({ passthrough: true }) reply: Reply,
  ): Promise<{ status: "ok"; token: string; expiresAt: number; user: SessionUser }> {
    const { login, password, browser, device } = (body ?? {}) as {
      login?: unknown;
      password?: unknown;
      browser?: unknown;
      device?: unknown;
    };
    if (typeof login !== "string" || typeof password !== "string") {
      throw new ApiError(400, "invalid_request", "login and password are required");
    }
    let result: Awaited<ReturnType<AuthService["signInWithPassword"]>>;
    try {
      result = await this.auth.signInWithPassword(
        login,
        password,
        Date.now(),
        deviceInfoOf(device),
      );
    } catch (error) {
      if (error instanceof MembershipError && error.code === "rate_limited") {
        throw new ApiError(429, error.code, error.message);
      }
      throw error;
    }
    if (result.status === "failed") {
      const status = result.reason === "invalid_credentials" ? 401 : 403;
      throw new ApiError(status, result.reason, result.reason);
    }
    await this.audit.record(result.org, result.user.login, {
      tool: "member",
      target: result.user.login,
      decision: "signed_in",
      detail: "local",
    });
    if (browser === true) {
      const seconds = Math.floor((result.expiresAt - Date.now()) / 1000);
      const secure = request.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
      reply.header(
        "set-cookie",
        `${SESSION_COOKIE}=${result.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure}`,
      );
      return { status: "ok", token: "", expiresAt: result.expiresAt, user: result.user };
    }
    return { status: "ok", token: result.token, expiresAt: result.expiresAt, user: result.user };
  }

  /** Signs into the console using the server's emergency administrator token (FR-ID-04). */
  @Post("emergency")
  @HttpCode(200)
  async signInEmergency(
    @Body() body: unknown,
    @Req() request: WithCaller,
    @Res({ passthrough: true }) reply: Reply,
  ): Promise<{ status: "ok"; user: SessionUser }> {
    const { token } = (body ?? {}) as { token?: unknown };
    if (typeof token !== "string" || token.trim() === "") {
      throw new ApiError(400, "invalid_request", "token is required");
    }
    const now = Date.now();
    try {
      this.auth.checkRateLimit("emergency", now);
    } catch (error) {
      if (error instanceof MembershipError) {
        throw new ApiError(429, error.code, error.message);
      }
      throw error;
    }
    const candidate = token.trim();
    if (!this.checks.matchesAdminToken(candidate)) {
      this.auth.recordFailure("emergency", now);
      throw new ApiError(
        401,
        "invalid_credentials",
        "The emergency administrator token is incorrect.",
      );
    }
    this.auth.clearFailures("emergency");
    const seconds = 12 * 3600;
    const secure = request.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
    reply.header(
      "set-cookie",
      `${SESSION_COOKIE}=${candidate}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure}`,
    );
    const resolved = await this.checks.resolveConsoleSession({
      method: "GET",
      headers: { authorization: `Bearer ${candidate}` },
    });
    await this.audit.record(resolved.org, resolved.label, {
      tool: "member",
      target: "emergency-admin",
      decision: "signed_in",
      detail: "emergency-token",
    });
    return { status: "ok", user: resolved.user };
  }

  /** Lets a signed-in local user rotate their own password. */
  @Post("password/change")
  @HttpCode(204)
  @UseGuards(UserGuard)
  async changePassword(@Req() request: WithCaller, @Body() body: unknown): Promise<void> {
    const { currentPassword, newPassword } = (body ?? {}) as {
      currentPassword?: unknown;
      newPassword?: unknown;
    };
    if (typeof currentPassword !== "string" || typeof newPassword !== "string") {
      throw new ApiError(400, "invalid_request", "currentPassword and newPassword are required");
    }
    const { org, user, token } = caller(request);
    if (user === undefined) throw new ApiError(403, "not_local_account", "No local account.");
    try {
      const login = await this.auth.changeOwnPassword(
        org,
        user.id,
        currentPassword,
        newPassword,
        token,
      );
      await this.audit.record(org, login, {
        tool: "member",
        target: login,
        decision: "password_changed",
      });
    } catch (error) {
      if (error instanceof MembershipError) {
        const status = error.code === "wrong_password" ? 401 : 409;
        throw new ApiError(status, error.code, error.message);
      }
      throw error;
    }
  }

  /** Begins a sign-in and returns the code to type in the browser. */
  @Post("device/start")
  @HttpCode(200)
  async start(): Promise<DeviceSignIn> {
    let started: DeviceSignIn | undefined;
    try {
      started = await this.auth.start(Date.now());
    } catch (error) {
      throw new ApiError(502, "identity_source_unavailable", (error as Error).message, true);
    }
    if (started === undefined) {
      throw new ApiError(
        404,
        "sign_in_disabled",
        "No identity source is configured on this server.",
      );
    }
    return started;
  }

  /** Asks whether the sign-in has been approved; on success returns the session token, once. */
  @Post("device/poll")
  @HttpCode(200)
  async poll(
    @Body() body: unknown,
    @Req() request: WithCaller,
    @Res({ passthrough: true }) reply: Reply,
  ): Promise<DeviceSignInResult> {
    const { handle, browser, device } = (body ?? {}) as {
      handle?: unknown;
      browser?: unknown;
      device?: unknown;
    };
    if (typeof handle !== "string") {
      throw new ApiError(400, "invalid_request", "handle is required");
    }
    const info = deviceInfoOf(device);
    let result: DeviceSignInResult;
    try {
      result = await this.auth.poll(handle, Date.now(), info);
    } catch (error) {
      throw new ApiError(502, "identity_source_unavailable", (error as Error).message, true);
    }
    if (result.status !== "ok" || browser !== true) return result;
    // A browser never sees the token: it is kept in a cookie scripts cannot read.
    const seconds = Math.floor((result.expiresAt - Date.now()) / 1000);
    const secure = request.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
    reply.header(
      "set-cookie",
      `${SESSION_COOKIE}=${result.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${seconds}${secure}`,
    );
    return { ...result, token: "" };
  }

  /**
   * Where an OIDC provider sends the browser back. The state in the query is
   * the secret that ties this visit to a sign-in in progress; nothing here
   * identifies the person until the code is redeemed.
   */
  @Get("oidc/callback")
  async oidcCallback(
    @Query() query: Record<string, string | undefined>,
    @Res() reply: { status(code: number): { send(body: unknown): void } },
  ): Promise<void> {
    if (this.oidc === undefined) {
      reply.status(404).send({ code: "no_oidc", message: "This server has no OIDC source." });
      return;
    }
    const { code, state, error } = query;
    if (typeof error === "string") {
      if (typeof state === "string") this.oidc.refuse(state, error);
      reply.status(200).send(donePage(`登录已被拒绝或取消：${error}。可以关闭此页。`));
      return;
    }
    if (typeof code !== "string" || typeof state !== "string") {
      reply.status(400).send(donePage("回调缺少参数。可以关闭此页。"));
      return;
    }
    try {
      const outcome = await this.oidc.callback(code, state);
      if (outcome.status === "confirm") {
        reply.status(200).send(confirmPage(state));
        return;
      }
      reply.status(200).send(donePage("登录完成。可以关闭此页，回到 Kaelvik。"));
    } catch (failure) {
      reply.status(400).send(donePage(`登录没有完成：${(failure as Error).message}`));
    }
  }

  /** The confirmation form's post: ties the browser to the device that started the sign-in. */
  @Post("oidc/confirm")
  async oidcConfirm(
    @Body() body: unknown,
    @Res() reply: { status(code: number): { send(body: unknown): void } },
  ): Promise<void> {
    if (this.oidc === undefined) {
      reply.status(404).send({ code: "no_oidc", message: "This server has no OIDC source." });
      return;
    }
    const { state, code } = (body ?? {}) as { state?: unknown; code?: unknown };
    if (typeof state !== "string" || typeof code !== "string") {
      reply.status(400).send(donePage("确认请求缺少参数。可以关闭此页，重新登录。"));
      return;
    }
    const outcome = this.oidc.confirm(state, code);
    if (outcome.status === "done") {
      reply.status(200).send(donePage("登录完成。可以关闭此页，回到 Kaelvik。"));
      return;
    }
    if (outcome.status === "choose_org") {
      reply.status(200).send(chooseOrgPage(state, outcome.orgs));
      return;
    }
    if (outcome.status === "wrong") {
      reply.status(200).send(confirmPage(state, { left: outcome.left }));
      return;
    }
    reply.status(400).send(donePage("这次登录已失效。可以关闭此页，重新登录。"));
  }

  /** The picker form's post: records the organization a multi-organization sign-in lands in. */
  @Post("oidc/org")
  async oidcOrg(
    @Body() body: unknown,
    @Res() reply: { status(code: number): { send(body: unknown): void } },
  ): Promise<void> {
    if (this.oidc === undefined) {
      reply.status(404).send({ code: "no_oidc", message: "This server has no OIDC source." });
      return;
    }
    const { state, org } = (body ?? {}) as { state?: unknown; org?: unknown };
    if (typeof state !== "string" || typeof org !== "string" || !this.oidc.chooseOrg(state, org)) {
      reply.status(400).send(donePage("组织选择无效或已过期。可以关闭此页，重新登录。"));
      return;
    }
    reply.status(200).send(donePage("登录完成。可以关闭此页，回到 Kaelvik。"));
  }

  @Get("me")
  @UseGuards(UserGuard)
  me(@Req() request: WithCaller): SessionUser | undefined {
    return caller(request).user;
  }

  @Post("logout")
  @HttpCode(204)
  async logout(
    @Req() request: WithCaller,
    @Res({ passthrough: true }) reply: Reply,
  ): Promise<void> {
    const token = presented(request);
    if (token !== "" && !this.checks.matchesAdminToken(token)) {
      const found = await this.auth.authenticate(token);
      if (found !== undefined) await this.auth.signOut(found.org, token);
    }
    reply.header("set-cookie", `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
  }
}
