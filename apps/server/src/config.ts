import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { withLegacyEnv } from "./legacy-env.js";

/** Everything the server needs from its surroundings. */
export interface Config {
  host: string;
  port: number;
  /** A PostgreSQL connection string. Without it an embedded database under `dataDir` is used. */
  databaseUrl: string | undefined;
  /** Where the embedded database and the signing key live. Without it both exist only in memory. */
  dataDir: string | undefined;
  /**
   * Bearer token of the emergency administrator, for when the identity source
   * is unreachable or nobody has signed in yet.
   */
  adminToken: string;
  /** Sign-in with GitHub. Without a client id nobody can sign in and only the emergency administrator works. */
  github: { clientId: string; webUrl: string; apiUrl: string } | undefined;
  /** Sign-in with a generic OpenID Connect provider (authorization code flow; PKCE when no secret). */
  oidc:
    | {
        issuer: string;
        clientId: string;
        clientSecret?: string;
        redirectUri: string;
        scopes: string;
        /** The provider name stored with each user. */
        name: string;
        /** The claim correlated with externally provisioned users; default `sub`. */
        externalIdClaim?: string;
      }
    | undefined;
  /**
   * Which configured source people sign in through: "github", "oidc", or the
   * name of a source a mounted module offers. Without it: github when set,
   * otherwise oidc, otherwise a lone module-provided source.
   */
  authProvider: string | undefined;
  /**
   * The organization's app on the code host. With it, desktops can submit
   * branches for review using credentials that last under an hour.
   */
  githubApp: { appId: string; privateKey: string; apiUrl: string; host: string } | undefined;
  /**
   * A GitLab instance submissions go to. `serverToken` is a service-account
   * personal access token; desktops receive project access tokens minted with it. the control plane revokes them after the normal submission lifetime; the platform's day-granular expiry is the fallback if it stops first.
   */
  gitlab?: { serverToken: string; apiUrl: string; host: string } | undefined;
  gitea?: { serverToken: string; apiUrl: string; host: string } | undefined;
  /** Sign-in names that are administrators, lowercase. */
  admins: string[];
  /** Sign-in names that may join as ordinary members, lowercase. Anyone else is turned away. */
  members: string[];
  /** How long a sign-in lasts. */
  sessionDays: number;
  /** Days audit records are kept before pruning removes them (ADR 0025); zero keeps them forever. */
  auditRetentionDays: number;
  /** Days replay frames are kept before pruning removes them (ADR 0027); zero keeps them forever. */
  replayRetentionDays: number;
  /**
   * The model desktops reach through this server. With it set, desktops need
   * no model key of their own. Without it the server relays nothing.
   */
  model:
    | {
        /** Base URL up to and including the version segment. */
        baseUrl: string;
        name: string;
        apiKey: string;
        contextTokens: number;
        /** Tokens one person may use per 24 hours; zero for no limit. */
        dailyTokens: number;
        /** Set when the endpoint is inside the organization's network; restricted projects may use it. */
        internal: boolean;
      }
    | undefined;
  /**
   * The embedding model desktops reach through `POST /v1/llm/embeddings` for
   * code search (ADR 0030). Code sections are sent to it, so a restricted
   * project only uses it when it is marked internal.
   */
  embedding?:
    | {
        /** Base URL up to and including the version segment. */
        baseUrl: string;
        name: string;
        /** Empty when the endpoint needs no key (a model served inside the network). */
        apiKey: string;
        internal: boolean;
      }
    | undefined;
  /** The built administrator console, served under /admin/. Without it only the API is served. */
  adminDir: string | undefined;
  /** A chat robot webhook for approval notices; absent means no outbound notice. */
  notify?: { webhookUrl: string; kind: "generic" | "feishu" | "dingtalk" | "wecom" } | undefined;
  /** Interactive approval cards (ADR 0014); all four parts are required together. */
  feishu?:
    | {
        appId: string;
        appSecret: string;
        verificationToken: string;
        chatId: string;
        encryptKey?: string | undefined;
      }
    | undefined;
  /** WeCom interactive approval (ADR 0016); all five parts are required together. */
  wecom?:
    | { corpId: string; agentId: string; secret: string; token: string; aesKey: string }
    | undefined;
  /** DingTalk interactive approval (ADR 0017); all five parts are required together. */
  dingtalk?:
    | {
        clientId: string;
        clientSecret: string;
        cardTemplateId: string;
        cardCallbackUrl: string;
        cardSecret: string;
        cardRouteKey: string;
        robotCode?: string | undefined;
      }
    | undefined;
  /**
   * Automatic pull-request review. Absent means no diff is sent to a model
   * unless a person asks for it themselves; organizations opt in explicitly
   * because review sends code to the configured gateway model.
   */
  review?: { model?: string | undefined; maxDiffChars: number } | undefined;
  /** How long a delivered bundle stays valid for a desktop that cannot reach the server. */
  bundleValidityDays: number;
  /**
   * Bearer token `GET /metrics` requires when set. Without it the endpoint
   * answers loopback callers only, so an exposed deployment leaks nothing by
   * default (ADR 0101's fallback).
   */
  metricsToken?: string | undefined;
  /**
   * Chat requests one person may start per minute through the gateway
   * (FR-MG-07); absent or 0 means unlimited. Token budgets are the
   * daily kind, set per model and per project.
   */
  llmRateRpm?: number | undefined;
  /**
   * Security platform forwarding (FR-AU-05): committed audit records are
   * pushed to every configured destination, best effort. `syslog` entries are
   * `udp://host:514` or `tcp://host:514` (octet-counted); `webhooks` are
   * http(s) endpoints posted JSON batches, `token` sent as a Bearer.
   */
  siem?: { syslog: string[]; webhooks: { url: string; token?: string | undefined }[] } | undefined;
  /**
   * Enterprise key service (FR-DS-03): when set, the server's data keys are
   * held wrapped by it and must be unwrapped at every start, so revoking the
   * key at the service remotely renders sealed data unreadable.
   */
  kms?: { url: string; keyId: string; token?: string | undefined } | undefined;
  /**
   * One-shot unattended agent tasks (ADR 0012). `publicUrl` is the address
   * runner children call back; without it they use the loopback port.
   */
  runner: {
    concurrency: number;
    timeoutMinutes: number;
    /** Writable subagents one task may run at once (ADR 0065); 0 turns them off. Absent means 3. */
    subagents?: number;
    publicUrl?: string | undefined;
  };
  /**
   * Continuous-integration watching (FR-GIT-05): opened submissions' checks
   * are always read; `fixAttempts` bounds how many automatic repairs a branch
   * gets before the failure is reported instead. Unset watches without fixing.
   */
  ci?: { fixAttempts: number } | undefined;
  /**
   * Ticket integration (FR-GIT-06): which system open work items are listed
   * from and where task outcomes are written back. Unset means the surface
   * reports itself unconfigured.
   */
  tickets?: import("./tickets.js").TicketSpec | undefined;
}

export const CONFIG = Symbol("config");

/**
 * Writable subagents per unattended task: 3 unless set, at most 8, 0 for none.
 * Each runs a model conversation, a core and the project's checks of its own,
 * on the runner host and against the model gateway's limits, times the
 * runner's own concurrency.
 */
export function runnerSubagents(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 3;
  const count = Math.floor(Number(value));
  return Number.isFinite(count) && count >= 0 ? Math.min(count, 8) : 3;
}

/** Reads the configuration from environment variables, refusing to start on weak or missing secrets. */
export function configFromEnv(rawEnv: NodeJS.ProcessEnv): Config {
  const env = withLegacyEnv(rawEnv);
  const secret = (name: string): string => {
    const value = env[name] ?? "";
    if (value.length < 24) {
      throw new Error(`${name} must be set to a random value of at least 24 characters`);
    }
    return value;
  };
  const adminToken = secret("KAELVIK_SERVER_ADMIN_TOKEN");
  const names = (value: string | undefined): string[] =>
    (value ?? "")
      .split(",")
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name !== "");
  const web = (env.KAELVIK_GITHUB_URL ?? "https://github.com").replace(/\/+$/, "");
  return {
    host: env.KAELVIK_SERVER_HOST ?? "127.0.0.1",
    port: Number(env.KAELVIK_SERVER_PORT ?? 7420),
    databaseUrl: env.KAELVIK_DATABASE_URL || undefined,
    dataDir: env.KAELVIK_SERVER_DATA ?? ".kaelvik-server",
    adminToken,
    github: env.KAELVIK_GITHUB_CLIENT_ID
      ? {
          clientId: env.KAELVIK_GITHUB_CLIENT_ID,
          webUrl: web,
          // GitHub Enterprise Server serves its API under the same address.
          apiUrl:
            env.KAELVIK_GITHUB_API_URL ??
            (web === "https://github.com" ? "https://api.github.com" : `${web}/api/v3`),
        }
      : undefined,
    oidc:
      env.KAELVIK_OIDC_ISSUER && env.KAELVIK_OIDC_CLIENT_ID && env.KAELVIK_OIDC_REDIRECT_URI
        ? {
            issuer: env.KAELVIK_OIDC_ISSUER.replace(/\/+$/, ""),
            clientId: env.KAELVIK_OIDC_CLIENT_ID,
            ...(env.KAELVIK_OIDC_CLIENT_SECRET
              ? { clientSecret: env.KAELVIK_OIDC_CLIENT_SECRET }
              : {}),
            redirectUri: env.KAELVIK_OIDC_REDIRECT_URI,
            scopes: env.KAELVIK_OIDC_SCOPES ?? "openid profile",
            name: env.KAELVIK_OIDC_NAME ?? "oidc",
            ...(env.KAELVIK_OIDC_EXTERNAL_ID_CLAIM
              ? { externalIdClaim: env.KAELVIK_OIDC_EXTERNAL_ID_CLAIM }
              : {}),
          }
        : undefined,
    authProvider:
      env.KAELVIK_AUTH_PROVIDER === "github" || env.KAELVIK_AUTH_PROVIDER === "oidc"
        ? env.KAELVIK_AUTH_PROVIDER
        : undefined,
    githubApp:
      env.KAELVIK_GITHUB_APP_ID && env.KAELVIK_GITHUB_APP_KEY_FILE
        ? {
            appId: env.KAELVIK_GITHUB_APP_ID,
            // Read once at start; the key is never written anywhere else.
            privateKey: readFileSync(env.KAELVIK_GITHUB_APP_KEY_FILE, "utf8"),
            apiUrl:
              env.KAELVIK_GITHUB_API_URL ??
              (web === "https://github.com" ? "https://api.github.com" : `${web}/api/v3`),
            host: new URL(web).host,
          }
        : undefined,
    gitlab:
      env.KAELVIK_GITLAB_URL && env.KAELVIK_GITLAB_TOKEN
        ? {
            serverToken: env.KAELVIK_GITLAB_TOKEN,
            apiUrl:
              env.KAELVIK_GITLAB_API_URL ?? `${env.KAELVIK_GITLAB_URL.replace(/\/+$/, "")}/api/v4`,
            host: new URL(env.KAELVIK_GITLAB_URL).host,
          }
        : undefined,
    gitea:
      env.KAELVIK_GITEA_URL && env.KAELVIK_GITEA_TOKEN
        ? {
            serverToken: env.KAELVIK_GITEA_TOKEN,
            apiUrl:
              env.KAELVIK_GITEA_API_URL ?? `${env.KAELVIK_GITEA_URL.replace(/\/+$/, "")}/api/v1`,
            host: new URL(env.KAELVIK_GITEA_URL).host,
          }
        : undefined,
    admins: names(env.KAELVIK_GITHUB_ADMINS),
    members: names(env.KAELVIK_GITHUB_MEMBERS),
    sessionDays: Number(env.KAELVIK_SESSION_DAYS ?? 30),
    auditRetentionDays: Number(env.KAELVIK_AUDIT_RETENTION_DAYS ?? 0),
    // Replay content is far bulkier than audit metadata, but its retention
    // defaults to the same policy unless the organization separates it.
    replayRetentionDays: Number(
      env.KAELVIK_REPLAY_RETENTION_DAYS ?? env.KAELVIK_AUDIT_RETENTION_DAYS ?? 0,
    ),
    model:
      env.KAELVIK_MODEL_BASE_URL && env.KAELVIK_MODEL_NAME && env.KAELVIK_MODEL_API_KEY
        ? {
            baseUrl: env.KAELVIK_MODEL_BASE_URL.replace(/\/+$/, ""),
            name: env.KAELVIK_MODEL_NAME,
            apiKey: env.KAELVIK_MODEL_API_KEY,
            contextTokens: Number(env.KAELVIK_MODEL_CONTEXT_TOKENS) || 128_000,
            dailyTokens: Number(env.KAELVIK_MODEL_DAILY_TOKENS) || 0,
            internal: env.KAELVIK_MODEL_INTERNAL === "1" || env.KAELVIK_MODEL_INTERNAL === "true",
          }
        : undefined,
    embedding:
      env.KAELVIK_EMBEDDING_BASE_URL && env.KAELVIK_EMBEDDING_MODEL
        ? {
            baseUrl: env.KAELVIK_EMBEDDING_BASE_URL.replace(/\/+$/, ""),
            name: env.KAELVIK_EMBEDDING_MODEL,
            apiKey: env.KAELVIK_EMBEDDING_API_KEY ?? "",
            internal:
              env.KAELVIK_EMBEDDING_INTERNAL === "1" || env.KAELVIK_EMBEDDING_INTERNAL === "true",
          }
        : undefined,
    notify:
      env.KAELVIK_NOTIFY_WEBHOOK_URL === undefined
        ? undefined
        : {
            webhookUrl: env.KAELVIK_NOTIFY_WEBHOOK_URL,
            kind: ["generic", "feishu", "dingtalk", "wecom"].includes(
              env.KAELVIK_NOTIFY_WEBHOOK_KIND ?? "",
            )
              ? (env.KAELVIK_NOTIFY_WEBHOOK_KIND as "generic" | "feishu" | "dingtalk" | "wecom")
              : "generic",
          },
    feishu:
      env.KAELVIK_FEISHU_APP_ID !== undefined &&
      env.KAELVIK_FEISHU_APP_SECRET !== undefined &&
      env.KAELVIK_FEISHU_VERIFICATION_TOKEN !== undefined &&
      env.KAELVIK_FEISHU_CHAT_ID !== undefined
        ? {
            appId: env.KAELVIK_FEISHU_APP_ID,
            appSecret: env.KAELVIK_FEISHU_APP_SECRET,
            verificationToken: env.KAELVIK_FEISHU_VERIFICATION_TOKEN,
            chatId: env.KAELVIK_FEISHU_CHAT_ID,
            ...(env.KAELVIK_FEISHU_ENCRYPT_KEY === undefined ||
            env.KAELVIK_FEISHU_ENCRYPT_KEY === ""
              ? {}
              : { encryptKey: env.KAELVIK_FEISHU_ENCRYPT_KEY }),
          }
        : undefined,
    wecom:
      env.KAELVIK_WECOM_CORPID !== undefined &&
      env.KAELVIK_WECOM_AGENTID !== undefined &&
      env.KAELVIK_WECOM_SECRET !== undefined &&
      env.KAELVIK_WECOM_TOKEN !== undefined &&
      env.KAELVIK_WECOM_AESKEY !== undefined
        ? {
            corpId: env.KAELVIK_WECOM_CORPID,
            agentId: env.KAELVIK_WECOM_AGENTID,
            secret: env.KAELVIK_WECOM_SECRET,
            token: env.KAELVIK_WECOM_TOKEN,
            aesKey: env.KAELVIK_WECOM_AESKEY,
          }
        : undefined,
    dingtalk:
      env.KAELVIK_DINGTALK_CLIENT_ID &&
      env.KAELVIK_DINGTALK_CLIENT_SECRET &&
      env.KAELVIK_DINGTALK_CARD_TEMPLATE_ID &&
      env.KAELVIK_DINGTALK_CARD_CALLBACK_URL &&
      env.KAELVIK_DINGTALK_CARD_SECRET
        ? {
            clientId: env.KAELVIK_DINGTALK_CLIENT_ID,
            clientSecret: env.KAELVIK_DINGTALK_CLIENT_SECRET,
            cardTemplateId: env.KAELVIK_DINGTALK_CARD_TEMPLATE_ID,
            cardCallbackUrl: env.KAELVIK_DINGTALK_CARD_CALLBACK_URL,
            cardSecret: env.KAELVIK_DINGTALK_CARD_SECRET,
            cardRouteKey:
              env.KAELVIK_DINGTALK_CARD_ROUTE_KEY ||
              `kaelvik-approval-${createHash("sha256").update(env.KAELVIK_DINGTALK_CARD_CALLBACK_URL).digest("hex").slice(0, 12)}`,
            ...(env.KAELVIK_DINGTALK_ROBOT_CODE
              ? { robotCode: env.KAELVIK_DINGTALK_ROBOT_CODE }
              : {}),
          }
        : undefined,
    review:
      env.KAELVIK_REVIEW_BOT === "1" || env.KAELVIK_REVIEW_BOT === "true"
        ? {
            ...(env.KAELVIK_REVIEW_MODEL?.trim() ? { model: env.KAELVIK_REVIEW_MODEL.trim() } : {}),
            maxDiffChars: Math.min(
              Math.max(Number(env.KAELVIK_REVIEW_MAX_DIFF_CHARS) || 80_000, 10_000),
              200_000,
            ),
          }
        : undefined,
    adminDir: env.KAELVIK_ADMIN_DIR ?? fileURLToPath(new URL("../../admin/dist", import.meta.url)),
    bundleValidityDays: Number(env.KAELVIK_BUNDLE_VALIDITY_DAYS ?? 7),
    metricsToken: env.KAELVIK_METRICS_TOKEN?.trim() || undefined,
    llmRateRpm: Math.max(0, Number(env.KAELVIK_LLM_RATE_RPM ?? 0) || 0),
    kms:
      env.KAELVIK_KMS_URL && env.KAELVIK_KMS_KEY
        ? {
            url: env.KAELVIK_KMS_URL,
            keyId: env.KAELVIK_KMS_KEY,
            ...(env.KAELVIK_KMS_TOKEN ? { token: env.KAELVIK_KMS_TOKEN } : {}),
          }
        : undefined,
    siem: (() => {
      const syslog = (env.KAELVIK_SIEM_SYSLOG ?? "")
        .split(",")
        .map((url) => url.trim())
        .filter((url) => url !== "");
      const webhookToken = env.KAELVIK_SIEM_WEBHOOK_TOKEN?.trim() || undefined;
      const webhooks = (env.KAELVIK_SIEM_WEBHOOK ?? "")
        .split(",")
        .map((url) => url.trim())
        .filter((url) => url !== "")
        .map((url) => ({ url, ...(webhookToken === undefined ? {} : { token: webhookToken }) }));
      return syslog.length === 0 && webhooks.length === 0 ? undefined : { syslog, webhooks };
    })(),
    ci: (() => {
      const attempts = Number(env.KAELVIK_CI_FIX_ATTEMPTS ?? 0);
      return Number.isFinite(attempts) && attempts > 0
        ? { fixAttempts: Math.min(Math.floor(attempts), 5) }
        : undefined;
    })(),
    tickets: (() => {
      const kind = (env.KAELVIK_TICKETS_KIND ?? "").trim().toLowerCase();
      const url = (env.KAELVIK_TICKETS_URL ?? "").trim().replace(/\/+$/, "");
      const token = env.KAELVIK_TICKETS_TOKEN ?? "";
      if (kind === "" || url === "" || token === "") return undefined;
      if (kind !== "jira" && kind !== "zentao" && kind !== "tapd") {
        throw new Error(`KAELVIK_TICKETS_KIND must be jira, zentao or tapd, not "${kind}"`);
      }
      return {
        kind,
        url,
        token,
        user: env.KAELVIK_TICKETS_USER?.trim() || undefined,
        query: env.KAELVIK_TICKETS_QUERY?.trim() || undefined,
        workspace: env.KAELVIK_TICKETS_WORKSPACE?.trim() || undefined,
      };
    })(),
    runner: {
      concurrency: Math.max(1, Number(env.KAELVIK_RUNNER_CONCURRENCY ?? 2) || 2),
      timeoutMinutes: Math.max(1, Number(env.KAELVIK_RUNNER_TIMEOUT_MINUTES ?? 30) || 30),
      subagents: runnerSubagents(env.KAELVIK_RUNNER_SUBAGENTS),
      ...(env.KAELVIK_SERVER_PUBLIC_URL === undefined || env.KAELVIK_SERVER_PUBLIC_URL === ""
        ? {}
        : { publicUrl: env.KAELVIK_SERVER_PUBLIC_URL.replace(/\/+$/, "") }),
    },
  };
}
