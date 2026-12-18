import "reflect-metadata";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { type INestApplication, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { FastifyAdapter, type NestFastifyApplication } from "@nestjs/platform-fastify";
import { eq } from "drizzle-orm";
import { Admission } from "./admission.js";
import { ApprovalsService } from "./approvals.service.js";
import { AuditService } from "./audit.service.js";
import { AuthService } from "./auth.service.js";
import { CiService } from "./ci.service.js";
import { CONFIG, type Config } from "./config.js";
import {
  ApprovalsController,
  AuditController,
  AuthController,
  HealthController,
  ImController,
  MembersController,
  OIDC_IDENTITY,
  PolicyController,
  ProjectsController,
  ReplayController,
  RolesController,
} from "./controllers.js";
import { Database } from "./database.js";
import { DingTalkService } from "./dingtalk.service.js";
import { DirectoryService } from "./directory.js";
import { FeishuService } from "./feishu.service.js";
import { GIT_APP, GitController, type GitSettings } from "./git.controller.js";
import { GiteaHost } from "./gitea-app.js";
import { type CodeHost, GitHubApp } from "./github-app.js";
import { GitLabHost } from "./gitlab-app.js";
import { CallerChecks, CapabilityGuard, UserGuard } from "./guards.js";
import { GitHubIdentity, type IdentityProvider, OidcIdentity } from "./identity.js";
import { Kms } from "./kms.js";
import { KnowledgeController } from "./knowledge.controller.js";
import { KnowledgeService } from "./knowledge.service.js";
import { withLegacyEnv } from "./legacy-env.js";
import { LlmController } from "./llm.controller.js";
import { LlmService } from "./llm.service.js";
import { MetricsService } from "./metrics.service.js";
import { ModelsService } from "./models.service.js";
import { Notifier } from "./notifications.js";
import { loadPlugins, PLUGIN_TOKENS } from "./plugins.js";
import { PolicyService } from "./policy.service.js";
import { ProjectsService } from "./projects.service.js";
import { ReplayKek, ReplayService } from "./replay.service.js";
import { ReviewController } from "./review.controller.js";
import { ReviewService } from "./review.service.js";
import { RolesService } from "./roles.service.js";
import { RunnerAssignmentController, RunnerController } from "./runner.controller.js";
import { RunnerService } from "./runner.service.js";
import { SchedulerService } from "./scheduler.service.js";
import { users } from "./schema.js";
import { SiemService } from "./siem.service.js";
import { Signer } from "./signing.js";
import { SubmissionService } from "./submission.service.js";
import { TicketsController } from "./tickets.controller.js";
import { ticketSource } from "./tickets.js";
import { TicketsService } from "./tickets.service.js";
import { UPDATES_ROOT, UpdatesController } from "./updates.js";
import { WeComService } from "./wecom.service.js";

@Module({})
class AppModule {}

export interface AppOptions {
  /** Where model keys are read from; the process environment unless a test gives its own. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Suppresses the framework's start-up log. */
  quiet?: boolean;
  /** Replaces the configured identity source; used by tests. */
  provider?: IdentityProvider;
  /** Replaces the network when reaching the model; used by tests. */
  fetch?: typeof fetch;
  /** Test seam: aim the Feishu API at a fake. */
  feishuApiBase?: string;
  /** Test seam: aim the WeCom API at a fake. */
  wecomApiBase?: string;
  /** Test seam: aim the DingTalk API at a fake. */
  dingtalkApiBase?: string;
  /** Test seams into the runner: a fake clone, a fake child, a fixed callback address. */
  runner?: {
    publicUrl?: string;
    clone?: (credential: { url: string; header: string }, into: string) => Promise<void>;
    spawn?: typeof import("node:child_process").spawn;
    host?: import("./github-app.js").CodeHost;
  };
  /** Test seams into the submission worker: a fake driver spawn and a fake code host. */
  submissions?: {
    spawn?: typeof import("node:child_process").spawn;
    host?: import("./github-app.js").CodeHost;
  };
  /** Test seam: a scripted ticket source instead of a configured one. */
  tickets?: import("./tickets.js").TicketSource;
}

/** Builds the server. The caller decides whether to listen on a port or drive it directly. */
export async function createApp(
  config: Config,
  options: AppOptions = {},
): Promise<INestApplication> {
  const { provider } = options;
  const database = await Database.open(config);
  const signer = await Signer.open(config.dataDir);
  // Server plugins named in KAELVIK_SERVER_PLUGINS are mounted beside the built-ins.
  const env = withLegacyEnv(options.env ?? process.env);
  const plugins = await loadPlugins(env);
  if (plugins.names.length > 0 && options.quiet !== true) {
    console.log(`server plugins: ${plugins.names.join(", ")}`);
  }
  const models = new ModelsService(database, env);
  const projects = new ProjectsService(database);
  const approvals = new ApprovalsService(
    database,
    config.notify === undefined
      ? undefined
      : new Notifier({
          ...config.notify,
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
          ...(config.runner.publicUrl === undefined ? {} : { consoleUrl: config.runner.publicUrl }),
        }),
  );
  const oidc =
    config.oidc === undefined
      ? undefined
      : new OidcIdentity({
          ...config.oidc,
          // Multi-organization sign-in disambiguation (ADR 0079): the callback
          // stops at an organization picker when the identity has more than one.
          orgsFor: (identity) =>
            database.orgsForMember(config.oidc?.name ?? "oidc", identity.externalId),
        });
  const github = config.github === undefined ? undefined : new GitHubIdentity(config.github);
  const builtin =
    config.authProvider === undefined
      ? (github ?? oidc)
      : config.authProvider === "github"
        ? github
        : config.authProvider === "oidc"
          ? oidc
          : undefined;
  // A name that is neither built-in source is looked up among the ones the
  // mounted plugins offer. Naming one that nothing provides is a boot-time
  // error: silently falling back would sign people in through the wrong
  // source, which is worse than not starting.
  let chosen: IdentityProvider | undefined = builtin;
  if (
    chosen === undefined &&
    config.authProvider !== undefined &&
    config.authProvider !== "github" &&
    config.authProvider !== "oidc"
  ) {
    chosen = plugins.identityProviders.find((source) => source.name === config.authProvider);
    if (chosen === undefined) {
      throw new Error(`KAELVIK_AUTH_PROVIDER names ${config.authProvider}, which nothing provides`);
    }
  }
  // With no choice configured and exactly one source on offer, that source is
  // the only way in - guessing among several would not be.
  if (chosen === undefined && config.authProvider === undefined) {
    if (github === undefined && oidc === undefined && plugins.identityProviders.length === 1) {
      chosen = plugins.identityProviders[0];
    }
  }
  const identity = provider ?? chosen;
  const audit = new AuditService(database);
  // SIEM forwarding hangs on the committed-records hook right away so even
  // the records written during start-up reach the security platform.
  const siem = new SiemService(config.siem ?? { syslog: [], webhooks: [] }, options.fetch);
  siem.attach(audit);
  const replay = new ReplayService(
    database,
    await ReplayKek.open(
      config.dataDir,
      config.kms === undefined ? undefined : new Kms({ ...config.kms }, options.fetch ?? fetch),
    ),
    audit,
  );
  for (const refused of plugins.refused) {
    console.warn(
      `server plugin NOT loaded: ${refused.plugin} (${refused.reason}); with KAELVIK_SERVER_PLUGIN_KEY set it must carry a matching detached <file>.sig`,
    );
    await audit.record(database.defaultOrg, "control-plane", {
      tool: "server-plugin",
      target: refused.plugin,
      decision: "refused",
      detail: refused.reason,
    });
  }
  const admission = new Admission(plugins.admission);
  const directory = new DirectoryService(database, admission);
  const roles = new RolesService(database);
  const feishu =
    config.feishu === undefined
      ? undefined
      : new FeishuService(
          {
            ...config.feishu,
            ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
            ...(options.feishuApiBase === undefined ? {} : { apiBase: options.feishuApiBase }),
          },
          database,
          approvals,
          audit,
        );
  if (feishu !== undefined) approvals.listen(feishu);
  const wecom =
    config.wecom === undefined
      ? undefined
      : new WeComService(
          {
            ...config.wecom,
            ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
            ...(options.wecomApiBase === undefined ? {} : { apiBase: options.wecomApiBase }),
          },
          database,
          approvals,
          audit,
        );
  if (wecom !== undefined) approvals.listen(wecom);
  const dingtalk =
    config.dingtalk === undefined
      ? undefined
      : new DingTalkService(
          {
            ...config.dingtalk,
            ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
            ...(options.dingtalkApiBase === undefined ? {} : { apiBase: options.dingtalkApiBase }),
          },
          database,
          approvals,
          audit,
        );
  if (dingtalk !== undefined) approvals.listen(dingtalk);
  const policies = new PolicyService(database, signer, config);
  const llm = new LlmService(database, config, options.fetch, models, projects, policies);
  const git: GitSettings = {
    // One organization submits to one code host. GitHub remains the
    // original form; GitLab is used when it is the one configured.
    app: ((): CodeHost | undefined => {
      const network = options.fetch === undefined ? {} : { fetch: options.fetch };
      if (config.githubApp !== undefined) {
        return new GitHubApp({ ...config.githubApp, ...network });
      }
      if (config.gitlab !== undefined) {
        return new GitLabHost({ ...config.gitlab, ...network });
      }
      if (config.gitea !== undefined) {
        return new GiteaHost({ ...config.gitea, ...network });
      }
      return undefined;
    })(),
    host: config.githubApp?.host ?? config.gitlab?.host ?? config.gitea?.host ?? "",
  };
  const coreBinary = env.KAELVIK_CORE;
  const auth = new AuthService(database, identity, config, admission);
  const reviews = new ReviewService(database, git.app, llm, audit, config.review, policies);
  const runner = new RunnerService(
    database,
    auth,
    options.runner?.host ?? git.app,
    audit,
    signer,
    projects,
    {
      concurrency: config.runner.concurrency,
      timeoutMinutes: config.runner.timeoutMinutes,
      ...(config.runner.subagents === undefined ? {} : { subagents: config.runner.subagents }),
      root: config.dataDir ?? ".kaelvik-server",
      // The task's commands must never read the control plane's own state: the whole
      // data directory (policy signing key, embedded database, connector tokens) and,
      // best effort, the environment file the process was started with. Workspaces
      // live beside the data directory, not inside it, so this can cover all of it.
      denyRead: [
        resolve(config.dataDir ?? ".kaelvik-server"),
        ...(existsSync(resolve(".env")) ? [resolve(".env")] : []),
      ],
      publicUrl:
        options.runner?.publicUrl ?? config.runner.publicUrl ?? `http://127.0.0.1:${config.port}`,
      cliEntry: fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url)),
      ...(coreBinary === undefined ? {} : { coreBinary }),
      ...(options.runner?.clone === undefined ? {} : { clone: options.runner.clone }),
      ...(options.runner?.spawn === undefined ? {} : { spawn: options.runner.spawn }),
    },
    { replay, policies },
  );
  const scheduler = new SchedulerService(database, runner, audit);
  const submissions = new SubmissionService(
    database,
    approvals,
    audit,
    policies,
    projects,
    reviews,
    options.submissions?.host ?? git.app,
    {
      root: config.dataDir ?? ".kaelvik-server",
      denyRead: [
        resolve(config.dataDir ?? ".kaelvik-server"),
        ...(existsSync(resolve(".env")) ? [resolve(".env")] : []),
      ],
      driverEntry: fileURLToPath(new URL("../dist/submission-driver.js", import.meta.url)),
      ...(coreBinary === undefined ? {} : { coreBinary }),
      policyKey: signer.publicKey,
      gitHost: { host: config.githubApp?.host ?? config.gitlab?.host ?? "" },
      ...(options.submissions?.spawn === undefined ? {} : { spawn: options.submissions.spawn }),
    },
  );
  feishu?.bindRunner(runner);
  wecom?.bindRunner(runner);
  // Task results reach the creator wherever they are registered, each best effort.
  const notifyMember = async (org: string, creatorId: string, text: string): Promise<void> => {
    const member = await database.within(org, async (db) => {
      const [row] = await db.select().from(users).where(eq(users.id, creatorId));
      return row;
    });
    if (member === undefined) return;
    const sends: Promise<void>[] = [];
    if (
      feishu !== undefined &&
      typeof member.feishuOpenId === "string" &&
      member.feishuOpenId !== ""
    )
      sends.push(feishu.notifyUser(member.feishuOpenId, text));
    if (wecom !== undefined && typeof member.wecomUserId === "string" && member.wecomUserId !== "")
      sends.push(wecom.notifyUser(member.wecomUserId, text));
    if (
      dingtalk !== undefined &&
      typeof member.dingtalkUserId === "string" &&
      member.dingtalkUserId !== ""
    )
      sends.push(dingtalk.notifyUser(member.dingtalkUserId, text));
    await Promise.all(sends);
  };
  submissions.bindNotifier(notifyMember);
  dingtalk?.bindRunner(runner);
  const tickets = new TicketsService(
    database,
    ticketSource(config.tickets) ?? options.tickets,
    runner,
    audit,
  );
  const ci = new CiService(database, options.submissions?.host ?? git.app, runner, audit, {
    fixAttempts: config.ci?.fixAttempts ?? 0,
  });
  ci.bindNotifier(notifyMember);
  const app = await NestFactory.create<NestFastifyApplication>(
    {
      module: AppModule,
      controllers: [
        HealthController,
        PolicyController,
        AuthController,
        AuditController,
        ReplayController,
        MembersController,
        RolesController,
        LlmController,
        GitController,
        ProjectsController,
        ApprovalsController,
        UpdatesController,
        ReviewController,
        RunnerController,
        RunnerAssignmentController,
        ImController,
        KnowledgeController,
        TicketsController,
        ...plugins.controllers,
      ],
      providers: [
        { provide: CONFIG, useValue: config },
        {
          provide: UPDATES_ROOT,
          useValue: join(config.dataDir ?? ".kaelvik-server", "updates"),
        },
        { provide: Database, useValue: database },
        { provide: DirectoryService, useValue: directory },
        { provide: RolesService, useValue: roles },
        { provide: Signer, useValue: signer },
        { provide: PolicyService, useValue: policies },
        { provide: AuthService, useValue: auth },
        // The callback only exists when the active source is OIDC, whichever way it was given.
        {
          provide: OIDC_IDENTITY,
          useValue: identity instanceof OidcIdentity ? identity : undefined,
        },
        { provide: AuditService, useValue: audit },
        { provide: ReplayService, useValue: replay },
        { provide: ProjectsService, useValue: projects },
        { provide: ApprovalsService, useValue: approvals },
        { provide: GIT_APP, useValue: git },
        { provide: ModelsService, useValue: models },
        { provide: LlmService, useValue: llm },
        { provide: MetricsService, useValue: new MetricsService(database) },
        { provide: ReviewService, useValue: reviews },
        { provide: RunnerService, useValue: runner },
        { provide: SchedulerService, useValue: scheduler },
        { provide: SubmissionService, useValue: submissions },
        { provide: KnowledgeService, useValue: new KnowledgeService(database) },
        { provide: TicketsService, useValue: tickets },
        { provide: CiService, useValue: ci },
        { provide: FeishuService, useValue: feishu },
        { provide: WeComService, useValue: wecom },
        { provide: DingTalkService, useValue: dingtalk },
        CallerChecks,
        { provide: PLUGIN_TOKENS.auth, useExisting: CallerChecks },
        { provide: PLUGIN_TOKENS.audit, useExisting: AuditService },
        { provide: PLUGIN_TOKENS.database, useExisting: Database },
        { provide: PLUGIN_TOKENS.directory, useExisting: DirectoryService },
        { provide: PLUGIN_TOKENS.roles, useExisting: RolesService },
        { provide: PLUGIN_TOKENS.replay, useExisting: ReplayService },
        { provide: PLUGIN_TOKENS.projects, useExisting: ProjectsService },
        { provide: PLUGIN_TOKENS.policies, useExisting: PolicyService },
        UserGuard,
        CapabilityGuard,
        ...plugins.providers,
      ],
    },
    // A conversation with its history is far larger than the framework's default limit for a request.
    new FastifyAdapter({ bodyLimit: 32 * 1024 * 1024 }),
    options.quiet === true ? { logger: false } : {},
  );
  const fastify = app.getHttpAdapter().getInstance();
  // Feishu signs its callbacks over the bytes as they arrived. Fastify v5
  // keeps no raw body, so the one route that needs it gets a tapping copy of
  // the stream; every other route passes through untouched.
  (
    fastify as unknown as {
      addHook(
        name: string,
        hook: (
          request: { url: string; rawBody?: Buffer },
          reply: unknown,
          payload: NodeJS.ReadableStream,
          done: (error: Error | null, stream?: NodeJS.ReadableStream) => void,
        ) => void,
      ): void;
    }
  ).addHook("preParsing", (request, _reply, payload, done) => {
    if (!request.url.startsWith("/v1/im/feishu/")) {
      done(null, payload);
      return;
    }
    const chunks: Buffer[] = [];
    payload.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    payload.on("end", () => {
      request.rawBody = Buffer.concat(chunks);
    });
    const copy = new PassThrough();
    payload.pipe(copy);
    done(null, copy);
  });
  if (config.adminDir !== undefined && existsSync(join(config.adminDir, "index.html"))) {
    app.useStaticAssets({ root: config.adminDir, prefix: "/admin/" });
    fastify.get("/admin", (_request, reply) => reply.redirect("/admin/"));
    // The console needs nothing from anywhere else, so the browser is told to load nothing from anywhere else.
    fastify.addHook("onSend", async (request, reply) => {
      if (request.url.startsWith("/admin")) {
        reply.header(
          "content-security-policy",
          "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        );
        reply.header("x-content-type-options", "nosniff");
        reply.header("referrer-policy", "no-referrer");
      }
    });
  }
  // WeCom callbacks post encrypted XML; fastify has no parser for it by default.
  (
    fastify as unknown as {
      addContentTypeParser(
        type: string,
        options: { parseAs: "string" },
        parser: (
          request: unknown,
          body: unknown,
          done: (error: null, value: unknown) => void,
        ) => void,
      ): void;
    }
  ).addContentTypeParser("text/xml", { parseAs: "string" }, (_request, body, done) => {
    done(null, body);
  });
  // Provisioning connectors label JSON as application/scim+json; the host
  // accepts the content type and leaves protocol-level parsing to the plugin
  // that serves it.
  (
    fastify as unknown as {
      addContentTypeParser(
        type: string,
        options: { parseAs: "string" },
        parser: (
          request: unknown,
          body: unknown,
          done: (error: Error | null, value?: unknown) => void,
        ) => void,
      ): void;
    }
  ).addContentTypeParser("application/scim+json", { parseAs: "string" }, (_request, body, done) => {
    // The serving plugin parses JSON itself so malformed input can be answered
    // in the protocol's error shape instead of the host's generic parser error.
    done(null, String(body));
  });
  // Audit retention (ADR 0025): once at startup and then once a day, tracked
  // by the day number so the minute tick does not prune over and over.
  const DAY_MS = 86_400_000;
  let prunedOn = -1;
  const prune = async (): Promise<void> => {
    if (config.auditRetentionDays <= 0 && config.replayRetentionDays <= 0) return;
    const day = Math.floor(Date.now() / DAY_MS);
    if (day === prunedOn) return;
    prunedOn = day;
    if (config.auditRetentionDays > 0) {
      const cutoff = Date.now() - config.auditRetentionDays * DAY_MS;
      await audit
        .prune(database.defaultOrg, cutoff, config.auditRetentionDays)
        .catch(() => undefined);
    }
    if (config.replayRetentionDays > 0) {
      const cutoff = new Date(Date.now() - config.replayRetentionDays * DAY_MS);
      await replay
        .prune(database.defaultOrg, cutoff, config.replayRetentionDays)
        .catch(() => undefined);
    }
  };
  // Discover tenants on every pass, including organizations created after
  // startup. Each service still performs business queries through within().
  // One slow code host or a failed worker must not stall the other tenants.
  const workers = {
    runner: (org: string) => runner.recover(org),
    reviews: (org: string) => reviews.recover(org),
    scheduler: (org: string) => scheduler.tick(org),
    submissions: (org: string) => submissions.tick(org),
    ci: (org: string) => ci.tick(org),
    tickets: (org: string) => tickets.tick(org),
  };
  let stopped = false;
  const recover = async () => {
    const orgs = await database.organizations();
    if (stopped) return;
    for (const { id } of orgs) {
      for (const [name, run] of Object.entries(workers)) {
        void run(id).catch(() => {
          if (!stopped)
            console.warn(`${name} recovery failed for organization ${id}; retrying next minute.`);
        });
      }
    }
    void prune();
  };
  await app.init();
  await recover();
  const recovery = setInterval(() => {
    void recover().catch(() => {
      if (!stopped) console.warn("Organization discovery failed; retrying next minute.");
    });
  }, 60_000);
  recovery.unref();
  const close = app.close.bind(app);
  app.close = async () => {
    stopped = true;
    clearInterval(recovery);
    await close();
    await database.close();
  };
  return app;
}
