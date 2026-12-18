import { timingSafeEqual } from "node:crypto";
import type { SessionUser } from "@kaelvik/protocol";
import {
  type CanActivate,
  type ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { AuthService } from "./auth.service.js";
import { ALL_CAPABILITIES, type Capability } from "./capabilities.js";
import { CONFIG, type Config } from "./config.js";
import { Database } from "./database.js";
import { ApiError } from "./errors.js";

/** Who is making a request, attached to it by a guard. */
export interface Caller {
  org: string;
  /** Absent for the emergency administrator, who is not a person in the directory. */
  user?: SessionUser;
  /** How to name the caller in records. */
  label: string;
  /** The session token presented, if any. */
  token?: string;
  /** The device the session is bound to; empty for sessions older than device binding. */
  deviceKey?: string;
}

export interface WithCaller {
  method?: string;
  headers: Record<string, string | undefined>;
  caller?: Caller;
}

/** The cookie a browser holds its session in. Scripts on the page cannot read it. */
export const SESSION_COOKIE = "kaelvik_session";
const LEGACY_SESSION_COOKIE = "cirqua_session";

/**
 * The token a request presents: a bearer token from a desktop, or the session
 * cookie from a browser.
 *
 * A cookie is sent by the browser whether or not our own page made the
 * request, so a request that changes something and is authenticated by cookie
 * must also carry a header that only a page from this origin can add.
 */
export function presented(request: WithCaller): string {
  const bearer = (request.headers.authorization ?? "").replace(/^Bearer /, "");
  if (bearer !== "") return bearer;
  const cookies = (request.headers.cookie ?? "").split(";").map((part) => part.trim());
  const cookie =
    cookies.find((part) => part.startsWith(`${SESSION_COOKIE}=`)) ??
    cookies.find((part) => part.startsWith(`${LEGACY_SESSION_COOKIE}=`));
  if (cookie === undefined) return "";
  const reading = request.method === "GET" || request.method === "HEAD";
  const consoleMark =
    request.headers["x-kaelvik-request"] === "1" || request.headers["x-cirqua-request"] === "1";
  if (!reading && !consoleMark) {
    throw new ApiError(403, "forbidden", "This request did not come from the console.");
  }
  return cookie.slice(cookie.indexOf("=") + 1);
}

function same(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

const UNAUTHORIZED = () => new ApiError(401, "unauthorized", "Sign in first.");

/**
 * The checks the guards make, callable from a handler. Server plugins
 * mounted through `KAELVIK_SERVER_PLUGINS` cannot reference the guard classes, so
 * they take this service through `PLUGIN_TOKENS.auth` and call it from their own
 * guards or handlers.
 */
@Injectable()
export class CallerChecks {
  constructor(
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(Database) private readonly db: Database,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  /** Resolves a signed-in person, records them on the request, and returns the caller. */
  async requireUser(request: WithCaller): Promise<Caller> {
    const token = presented(request);
    const user = await this.auth.authenticate(token);
    if (user === undefined) throw UNAUTHORIZED();
    const { org, deviceKey, ...person } = user;
    const caller: Caller = { org, user: person, label: person.login, token, deviceKey };
    request.caller = caller;
    return caller;
  }

  /** Resolves a signed-in administrator, or the emergency administrator's token. */
  async requireAdmin(request: WithCaller): Promise<Caller> {
    const token = presented(request);
    if (same(token, this.config.adminToken)) {
      const caller: Caller = { org: this.db.defaultOrg, label: "emergency-admin" };
      request.caller = caller;
      return caller;
    }
    const user = await this.auth.authenticate(token);
    if (user === undefined) throw UNAUTHORIZED();
    if (user.role !== "admin") {
      throw new ApiError(403, "forbidden", "Only an administrator may do this.");
    }
    const { org, ...person } = user;
    const caller: Caller = { org, user: person, label: person.login, token };
    request.caller = caller;
    return caller;
  }

  /**
   * Resolves a caller holding one capability (ADR 0081). The emergency
   * administrator's token holds them all; anyone else needs the capability
   * among their effective ones — their role's base plus live grants.
   */
  async requireCapability(request: WithCaller, capability: Capability): Promise<Caller> {
    const token = presented(request);
    if (same(token, this.config.adminToken)) {
      const caller: Caller = { org: this.db.defaultOrg, label: "emergency-admin" };
      request.caller = caller;
      return caller;
    }
    const user = await this.auth.authenticate(token);
    if (user === undefined) throw UNAUTHORIZED();
    if (!user.capabilities.includes(capability)) {
      throw new ApiError(403, "forbidden", `This request needs the ${capability} capability.`);
    }
    const { org, ...person } = user;
    const caller: Caller = { org, user: person, label: person.login, token };
    request.caller = caller;
    return caller;
  }

  /**
   * Resolves whoever is using the browser console: a signed-in person (even if
   * they lack `console.read`, so the UI can explain why), or the emergency
   * administrator token (FR-ID-04). Desktops/CLIs still use `requireUser`.
   */
  async resolveConsoleSession(request: WithCaller): Promise<Caller & { user: SessionUser }> {
    const token = presented(request);
    if (token === "") throw UNAUTHORIZED();
    if (same(token, this.config.adminToken)) {
      const emergency: SessionUser = {
        id: "emergency-admin",
        login: "emergency-admin",
        name: "Emergency Admin",
        role: "admin",
        provider: "emergency",
        capabilities: [...ALL_CAPABILITIES],
      };
      const caller: Caller & { user: SessionUser } = {
        org: this.db.defaultOrg,
        user: emergency,
        label: "emergency-admin",
      };
      request.caller = caller;
      return caller;
    }
    const user = await this.auth.authenticate(token);
    if (user === undefined) throw UNAUTHORIZED();
    const { org, ...person } = user;
    const caller: Caller & { user: SessionUser } = {
      org,
      user: person,
      label: person.login,
      token,
    };
    request.caller = caller;
    return caller;
  }

  /** Checks whether a candidate string matches the configured emergency administrator token. */
  matchesAdminToken(candidate: string): boolean {
    return candidate !== "" && same(candidate, this.config.adminToken);
  }
}

/** Lets a signed-in person through and records who they are on the request. */
@Injectable()
export class UserGuard implements CanActivate {
  constructor(@Inject(CallerChecks) private readonly checks: CallerChecks) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    await this.checks.requireUser(context.switchToHttp().getRequest<WithCaller>());
    return true;
  }
}

/** Marks a handler or controller with the capability it needs (ADR 0081). */
export const RequireCapability = (capability: Capability) =>
  SetMetadata("kaelvik.capability", capability);

/**
 * Lets through a caller holding the capability `@RequireCapability` names —
 * checked at the handler first, then the controller. The emergency
 * administrator's token holds every capability.
 */
@Injectable()
export class CapabilityGuard implements CanActivate {
  constructor(
    @Inject(CallerChecks) private readonly checks: CallerChecks,
    @Inject(Reflector) private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const capability = this.reflector.getAllAndOverride<Capability>("kaelvik.capability", [
      context.getHandler(),
      context.getClass(),
    ]);
    if (capability === undefined) {
      throw new ApiError(
        500,
        "guard_misconfigured",
        "CapabilityGuard used without @RequireCapability.",
      );
    }
    await this.checks.requireCapability(
      context.switchToHttp().getRequest<WithCaller>(),
      capability,
    );
    return true;
  }
}
