import {
  type Overview,
  type PolicyVersion,
  parseBrowserNetwork,
  parseExtensionPolicy,
  parseGates,
  parseNetwork,
  parsePermissionPolicy,
  parsePolicyDlp,
  parseProcedures,
  type SignedBundle,
} from "@kaelvik/protocol";
import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { AuditService } from "../audit.service.js";
import {
  CONNECTOR_TOKEN_TTL_SECONDS,
  connectorToken as mintConnectorToken,
  remoteConnectorUrl,
} from "../connector-tokens.js";
import { Database } from "../database.js";
import { ApiError } from "../errors.js";
import { CapabilityGuard, RequireCapability, type WithCaller } from "../guards.js";
import { type PolicyContent, PolicyService, StalePolicy } from "../policy.service.js";
import { ProjectsService, projectKey } from "../projects.service.js";
import { Signer } from "../signing.js";
import { caller, type Reply, serversValid } from "./shared.js";

@Controller("v1")
export class PolicyController {
  constructor(
    @Inject(PolicyService) private readonly policy: PolicyService,
    @Inject(ProjectsService) private readonly projects: ProjectsService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Database) private readonly db: Database,
    @Inject(Signer) private readonly signer: Signer,
  ) {}

  /** The current signed policy, or 304 when the desktop already has it. */
  @Get("policy/bundle")
  @UseGuards(CapabilityGuard)
  @RequireCapability("agent.use")
  async bundle(
    @Req() request: WithCaller,
    @Headers("if-none-match") known: string | undefined,
    @Query("repo") repo: string | undefined,
    @Res({ passthrough: true }) reply: Reply,
  ): Promise<SignedBundle | undefined> {
    const { org, user } = caller(request);
    // A bundle is issued for a person; the emergency administrator is not one.
    if (user === undefined) {
      throw new ApiError(401, "unauthorized", "Sign in first.");
    }
    // The bundle is issued for one repository and says what this person may do there.
    const repository = repo === undefined ? undefined : projectKey(repo);
    const project =
      repository === undefined || user === undefined
        ? undefined
        : await this.projects.roleIn(org, repository, user);
    const current = await this.policy.current(org, Date.now(), {
      ...(repository === undefined ? {} : { repository }),
      ...(project === undefined ? {} : { project }),
      // The member's department picks its standards layer for this bundle.
      ...(user.department === undefined || user.department === ""
        ? {}
        : { department: user.department }),
    });
    if (current === undefined) {
      throw new ApiError(404, "no_policy", "No policy has been published for this organization.");
    }
    reply.header("etag", current.tag);
    if (known === current.tag) {
      reply.status(304);
      return undefined;
    }
    return current.signed();
  }

  /**
   * Mints a short-lived JWS vouching for the calling member toward one declared
   * connector (ADR 0082). Only servers the current policy flagged
   * `identity: "user"` and gave as a remote URL are eligible.
   */
  @Post("connectors/tokens")
  @HttpCode(200)
  @UseGuards(CapabilityGuard)
  @RequireCapability("agent.use")
  async connectorToken(
    @Req() request: WithCaller,
    @Body() body: { server?: unknown } | undefined,
  ): Promise<{ token: string; expiresAt: number }> {
    const { org, user } = caller(request);
    // The token vouches for a person; the emergency administrator is not one.
    if (user === undefined) {
      throw new ApiError(401, "unauthorized", "Sign in first.");
    }
    const name = typeof body?.server === "string" ? body.server.trim() : "";
    if (name === "") {
      throw new ApiError(400, "bad_request", "server must name a declared connector");
    }
    const connector = (await this.policy.connectorServers(org)).find(
      (server) => server.name === name,
    );
    const aud = connector === undefined ? undefined : remoteConnectorUrl(connector.command);
    if (connector === undefined || aud === undefined) {
      throw new ApiError(404, "no_such_connector", "The policy declares no such connector.");
    }
    const now = Math.floor(Date.now() / 1000);
    const exp = now + CONNECTOR_TOKEN_TTL_SECONDS;
    return {
      token: mintConnectorToken(this.signer, {
        iss: org,
        sub: user.id,
        login: user.login,
        name: user.name,
        aud,
        scope: "mcp-user",
        iat: now,
        exp,
      }),
      expiresAt: exp * 1000,
    };
  }

  /** Every published version, newest first, for the console to show and to edit from. */
  @Get("admin/policy/versions")
  @UseGuards(CapabilityGuard)
  @RequireCapability("policy.manage")
  versions(@Req() request: WithCaller): Promise<PolicyVersion[]> {
    return this.policy.versions(caller(request).org);
  }

  @Get("admin/overview")
  @UseGuards(CapabilityGuard)
  @RequireCapability("console.read")
  async overview(@Req() request: WithCaller): Promise<Overview> {
    const { org } = caller(request);
    const [latest] = await this.policy.versions(org, 1);
    return {
      ...(await this.db.overview(org, Date.now())),
      policy:
        latest === undefined
          ? null
          : {
              version: latest.version,
              publishedBy: latest.publishedBy,
              publishedAt: latest.publishedAt,
            },
    };
  }

  /** The public half of the signing key, for an administrator to copy into desktop configuration. */
  @Get("admin/policy/key")
  @UseGuards(CapabilityGuard)
  @RequireCapability("policy.manage")
  key(): { publicKey: string; fingerprint: string } {
    return { publicKey: this.signer.publicKey, fingerprint: this.signer.fingerprint };
  }

  /**
   * The same public key for a desktop joining the organization. It is not a
   * secret; the desktop shows the fingerprint so the person can compare it
   * with the one the administrator gave them before trusting it.
   */
  @Get("policy/key")
  publicKey(): { publicKey: string; fingerprint: string } {
    return { publicKey: this.signer.publicKey, fingerprint: this.signer.fingerprint };
  }

  @Post("admin/policy")
  @HttpCode(201)
  @UseGuards(CapabilityGuard)
  @RequireCapability("policy.manage")
  async publish(@Req() request: WithCaller, @Body() body: unknown): Promise<{ version: number }> {
    const procedures = parseProcedures((body as { procedures?: unknown } | null)?.procedures);
    if (typeof procedures === "string") {
      throw new ApiError(400, "invalid_policy", procedures);
    }
    const given = (body as { network?: unknown }).network;
    const network = given === undefined || given === null ? undefined : parseNetwork(given);
    if (typeof network === "string") {
      throw new ApiError(400, "invalid_policy", network);
    }
    const givenBrowser = (body as { browserNetwork?: unknown }).browserNetwork;
    const browserNetwork =
      givenBrowser === undefined || givenBrowser === null
        ? undefined
        : parseBrowserNetwork(givenBrowser);
    if (typeof browserNetwork === "string") {
      throw new ApiError(400, "invalid_policy", browserNetwork);
    }
    const givenDlp = (body as { dlp?: unknown }).dlp;
    const dlp = givenDlp === undefined || givenDlp === null ? undefined : parsePolicyDlp(givenDlp);
    if (typeof dlp === "string") {
      throw new ApiError(400, "invalid_policy", dlp);
    }
    const { gates: listed, standards: written } = body as { gates?: unknown; standards?: unknown };
    const gates = listed === undefined || listed === null ? undefined : parseGates(listed);
    if (typeof gates === "string") {
      throw new ApiError(400, "invalid_policy", gates);
    }
    const { checks: listedChecks } = body as { checks?: unknown };
    const checks =
      listedChecks === undefined || listedChecks === null ? undefined : parseGates(listedChecks);
    if (typeof checks === "string") {
      throw new ApiError(400, "invalid_policy", checks);
    }
    if (
      written !== undefined &&
      written !== null &&
      (typeof written !== "string" || written.length > 20_000)
    ) {
      throw new ApiError(
        400,
        "invalid_policy",
        "standards must be text of at most 20000 characters",
      );
    }
    const standards = typeof written === "string" && written.trim() !== "" ? written : undefined;
    const { mcpServers: listedServers } = body as { mcpServers?: unknown };
    if (listedServers !== undefined && !serversValid(listedServers)) {
      throw new ApiError(
        400,
        "invalid_policy",
        "mcpServers must be a list of at most 20 { name, command, identity? } entries",
      );
    }
    const { hooks: listedHooks } = body as { hooks?: unknown };
    const hookEvents = new Set([
      "before_tool",
      "after_tool",
      "stop",
      "prompt",
      "session_start",
      "pre_compact",
      "subagent_stop",
    ]);
    if (
      listedHooks !== undefined &&
      (!Array.isArray(listedHooks) ||
        listedHooks.length > 20 ||
        listedHooks.some(
          (hook) =>
            !hookEvents.has((hook as { event?: unknown }).event as string) ||
            typeof (hook as { command?: unknown }).command !== "string" ||
            ((hook as { command?: string }).command ?? "").trim() === "" ||
            ((hook as { command?: string }).command ?? "").length > 1000 ||
            ((hook as { match?: unknown }).match !== undefined &&
              typeof (hook as { match?: unknown }).match !== "string"),
        ))
    ) {
      throw new ApiError(
        400,
        "invalid_policy",
        "hooks must be a list of at most 20 { event, match?, command } entries",
      );
    }
    const { extensions: listedExtensions } = body as { extensions?: unknown };
    const extensions =
      listedExtensions === undefined || listedExtensions === null
        ? undefined
        : parseExtensionPolicy(listedExtensions);
    if (typeof extensions === "string") {
      throw new ApiError(400, "invalid_policy", extensions);
    }
    const { permissions: listedPermissions } = body as { permissions?: unknown };
    const permissions =
      listedPermissions === undefined || listedPermissions === null
        ? undefined
        : parsePermissionPolicy(listedPermissions);
    if (typeof permissions === "string") {
      throw new ApiError(400, "invalid_policy", permissions);
    }
    const { projects: listedProjects } = body as { projects?: unknown };
    const repoKey = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
    const serversOk = serversValid;
    const hooksOk = (value: unknown) =>
      Array.isArray(value) &&
      value.length <= 20 &&
      value.every(
        (hook) =>
          hookEvents.has((hook as { event?: unknown }).event as string) &&
          typeof (hook as { command?: unknown }).command === "string" &&
          ((hook as { command?: string }).command ?? "").trim() !== "" &&
          ((hook as { command?: string }).command ?? "").length <= 1000 &&
          ((hook as { match?: unknown }).match === undefined ||
            typeof (hook as { match?: unknown }).match === "string"),
      );
    if (listedProjects !== undefined) {
      const problem = (() => {
        if (typeof listedProjects !== "object" || listedProjects === null) {
          return "projects must be an object keyed by owner/name";
        }
        const entries = Object.entries(listedProjects);
        if (entries.length > 50) return "projects may name at most 50 repositories";
        for (const [key, rules] of entries) {
          if (!repoKey.test(key)) return `"${key}" is not an owner/name repository`;
          if (typeof rules !== "object" || rules === null || Array.isArray(rules)) {
            return `the rules for ${key} must be an object`;
          }
          const held = rules as Record<string, unknown>;
          for (const field of Object.keys(held)) {
            if (
              ![
                "procedures",
                "network",
                "browserNetwork",
                "gates",
                "checks",
                "standards",
                "mcpServers",
                "hooks",
                "permissions",
                "recordSessions",
                "dlp",
              ].includes(field)
            ) {
              return `"${field}" is not a field a project may override`;
            }
          }
          if (held.procedures !== undefined && typeof parseProcedures(held.procedures) === "string")
            return `procedures for ${key}: ${parseProcedures(held.procedures)}`;
          if (
            held.network !== undefined &&
            held.network !== null &&
            typeof parseNetwork(held.network) === "string"
          )
            return `network for ${key}: ${parseNetwork(held.network)}`;
          if (
            held.browserNetwork !== undefined &&
            held.browserNetwork !== null &&
            typeof parseBrowserNetwork(held.browserNetwork) === "string"
          )
            return `browserNetwork for ${key}: ${parseBrowserNetwork(held.browserNetwork)}`;
          if (held.recordSessions !== undefined && typeof held.recordSessions !== "boolean")
            return `recordSessions for ${key} must be a boolean`;
          if (held.dlp !== undefined) {
            const parsed = parsePolicyDlp(held.dlp);
            if (typeof parsed === "string") return `dlp for ${key}: ${parsed}`;
            held.dlp = parsed;
          }
          if (held.gates !== undefined && typeof parseGates(held.gates) === "string")
            return `gates for ${key}: ${parseGates(held.gates)}`;
          if (held.checks !== undefined && typeof parseGates(held.checks) === "string")
            return `checks for ${key}: ${parseGates(held.checks)}`;
          if (
            held.standards !== undefined &&
            (typeof held.standards !== "string" || held.standards.length > 20_000)
          )
            return `standards for ${key} must be text of at most 20000 characters`;
          if (held.mcpServers !== undefined && !serversOk(held.mcpServers))
            return `mcpServers for ${key} must be a list of at most 20 { name, command, identity? } entries`;
          if (held.permissions !== undefined) {
            const parsed = parsePermissionPolicy(held.permissions);
            if (typeof parsed === "string") return `permissions for ${key}: ${parsed}`;
            held.permissions = parsed;
          }
          if (held.hooks !== undefined && !hooksOk(held.hooks))
            return `hooks for ${key} must be a list of at most 20 { event, match?, command } entries`;
        }
        return undefined;
      })();
      if (problem !== undefined) throw new ApiError(400, "invalid_policy", problem);
    }
    const { departments: listedDepartments } = body as { departments?: unknown };
    if (listedDepartments !== undefined) {
      const problem = (() => {
        if (typeof listedDepartments !== "object" || listedDepartments === null) {
          return "departments must be an object keyed by department name";
        }
        const entries = Object.entries(listedDepartments);
        if (entries.length > 50) return "departments may name at most 50 entries";
        for (const [name, rules] of entries) {
          if (name.trim() === "" || name.length > 50) {
            return `"${name}" is not a usable department name`;
          }
          if (typeof rules !== "object" || rules === null || Array.isArray(rules)) {
            return `the rules for department ${name} must be an object`;
          }
          const held = rules as Record<string, unknown>;
          for (const field of Object.keys(held)) {
            if (!["standards", "dailyTokens", "checks"].includes(field)) {
              return `"${field}" is not a field a department may set`;
            }
          }
          if (held.checks !== undefined && typeof parseGates(held.checks) === "string")
            return `checks for ${name}: ${parseGates(held.checks)}`;
          if (
            held.standards !== undefined &&
            (typeof held.standards !== "string" || held.standards.length > 20_000)
          )
            return `standards for ${name} must be text of at most 20000 characters`;
          if (
            held.dailyTokens !== undefined &&
            (typeof held.dailyTokens !== "number" ||
              !Number.isInteger(held.dailyTokens) ||
              held.dailyTokens < 0 ||
              held.dailyTokens > 1_000_000_000)
          )
            return `dailyTokens for ${name} must be a non-negative integer`;
        }
        return undefined;
      })();
      if (problem !== undefined) throw new ApiError(400, "invalid_policy", problem);
    }
    // A bundle's gates cap at twenty: explicit gates plus every applicable
    // layer's checks are composed at issue, so every declared
    // repository-department combination must fit before this is stored.
    const listedCount = (value: unknown) => (Array.isArray(value) ? value.length : 0);
    const heldProjects = (listedProjects ?? {}) as Record<
      string,
      { gates?: unknown; checks?: unknown }
    >;
    const heldDepartments = (listedDepartments ?? {}) as Record<string, { checks?: unknown }>;
    const combined = (repo: string | undefined, dept: string | undefined) => {
      const rules = repo === undefined ? undefined : heldProjects[repo];
      return (
        listedCount(rules?.gates ?? gates) +
        (checks?.length ?? 0) +
        listedCount(dept === undefined ? undefined : heldDepartments[dept]?.checks) +
        listedCount(rules?.checks)
      );
    };
    const worst = Math.max(
      ...[undefined, ...Object.keys(heldProjects)].flatMap((repo) =>
        [undefined, ...Object.keys(heldDepartments)].map((dept) => combined(repo, dept)),
      ),
    );
    if (worst > 20) {
      throw new ApiError(
        400,
        "invalid_policy",
        `explicit gates plus every layer's checks may not exceed 20; this policy would issue ${worst}`,
      );
    }
    const requireBound = (body as { requireBoundDevices?: unknown }).requireBoundDevices;
    if (requireBound !== undefined && typeof requireBound !== "boolean") {
      throw new ApiError(400, "invalid_policy", "requireBoundDevices must be a boolean");
    }
    const recordSessions = (body as { recordSessions?: unknown }).recordSessions;
    if (recordSessions !== undefined && typeof recordSessions !== "boolean") {
      throw new ApiError(400, "invalid_policy", "recordSessions must be a boolean");
    }
    const basedOn = (body as { basedOn?: unknown }).basedOn;
    const { org, label } = caller(request);
    let version: number;
    try {
      version = await this.policy.publish(
        org,
        {
          procedures,
          ...(network === undefined ? {} : { network }),
          ...(browserNetwork === undefined || Object.keys(browserNetwork).length === 0
            ? {}
            : { browserNetwork }),
          ...(gates === undefined || gates.length === 0 ? {} : { gates }),
          ...(checks === undefined || checks.length === 0 ? {} : { checks }),
          ...(standards === undefined ? {} : { standards }),
          ...(listedServers === undefined
            ? {}
            : { mcpServers: listedServers as { name: string; command: string }[] }),
          ...(listedHooks === undefined
            ? {}
            : {
                hooks: listedHooks as {
                  event:
                    | "before_tool"
                    | "after_tool"
                    | "stop"
                    | "prompt"
                    | "session_start"
                    | "pre_compact"
                    | "subagent_stop";
                  match?: string;
                  command: string;
                }[],
              }),
          ...(extensions === undefined || Object.keys(extensions).length === 0
            ? {}
            : { extensions }),
          ...(permissions === undefined || Object.keys(permissions).length === 0
            ? {}
            : { permissions }),
          ...(listedProjects === undefined
            ? {}
            : { projects: listedProjects as NonNullable<PolicyContent["projects"]> }),
          ...(listedDepartments === undefined
            ? {}
            : {
                departments: listedDepartments as NonNullable<PolicyContent["departments"]>,
              }),
          ...(requireBound === true ? { requireBoundDevices: true } : {}),
          ...(recordSessions === true ? { recordSessions: true } : {}),
          ...(dlp === undefined ? {} : { dlp }),
        },
        label,
        typeof basedOn === "number" ? basedOn : undefined,
      );
    } catch (error) {
      if (error instanceof StalePolicy) {
        throw new ApiError(409, "stale_policy", error.message);
      }
      throw error;
    }
    await this.audit.record(org, label, {
      tool: "policy",
      target: `version ${version}`,
      decision: "published",
      detail: procedures.map((procedure) => procedure.id).join(", "),
    });
    return { version };
  }
}
