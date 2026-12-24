import { type CoreGateway, createOpenAiEmbedder, type Embedder } from "@kaelvik/agent-runtime";
import {
  createAnthropicClient,
  createOpenAiCompatibleClient,
  createOpenAiResponsesClient,
  type ModelClient,
} from "@kaelvik/engine";
import type { OrgApproval } from "@kaelvik/protocol";
import type { PolicyInfo, SessionEvent } from "../shared.js";
import type { Account } from "./account.js";
import { currentLocale, t } from "./i18n.js";
import type { PolicySync } from "./policy-sync.js";
import type { ModelProfile, SettingsStore } from "./settings.js";

/** The organization's relayed model, as the control plane describes it. */
export interface OrgModel {
  model: string;
  contextTokens: number;
  /** The models the person may choose for this project. */
  models: {
    id: string;
    name: string;
    contextTokens: number;
    inputPrice: number;
    outputPrice: number;
    cacheReadPrice?: number;
    cacheWritePrice?: number;
    /** The wire protocol the upstream speaks; absent means chat completions. */
    protocol?: "openai" | "anthropic";
  }[];
}

/** What the gateway runtime needs from the host; policy is read at call time. */
export interface OrgGatewayHost {
  account: Account;
  settings: SettingsStore;
  policySync: PolicySync;
  policy: () => PolicyInfo;
  cores: () => CoreGateway[];
  emit: (event: SessionEvent) => void;
}

/** The control plane's relayed model and git host, and the model clients built on top of them or the person's own profiles. */
export function createOrgGateway(host: OrgGatewayHost) {
  /** The organization's model, when the control plane relays requests to it and someone is signed in. */
  const state = {
    orgModel: undefined as OrgModel | undefined,
    /** The project is restricted: requests may only reach models inside the organization's network. */
    orgRestricted: false,
    /** The embedding model the control plane relays for this project's code search, if any (ADR 0030). */
    orgEmbedding: undefined as string | undefined,
    /** The gateway model the person picked, when it differs from the organization's default. */
    gatewayChoice: undefined as string | undefined,
    /** How work is submitted for review right now; given to every core, including ones started later. */
    gitHost: undefined as Parameters<CoreGateway["setGitHost"]>[0],
  };

  /** The gateway model requests ask for: the person's pick while it is still offered, else the default. */
  function gatewayModel():
    | {
        id: string;
        name: string;
        contextTokens: number;
        inputPrice: number;
        outputPrice: number;
        cacheReadPrice?: number;
        cacheWritePrice?: number;
        protocol?: "openai" | "anthropic";
      }
    | undefined {
    if (state.orgModel === undefined) return undefined;
    const offered = state.orgModel.models;
    return (
      offered.find((item) => item.id === state.gatewayChoice) ??
      offered.find((item) => item.id === state.orgModel?.model) ?? {
        id: state.orgModel.model,
        name: state.orgModel.model,
        contextTokens: state.orgModel.contextTokens,
        inputPrice: 0,
        outputPrice: 0,
      }
    );
  }

  /** Tells the gateway which registered project the work is for, so it can offer that project's models. */
  function projectHeader(): Record<string, string> {
    const key = host.policy().project?.key;
    return key === undefined || key === ""
      ? {}
      : { "x-kaelvik-project": key, "x-cirqua-project": key };
  }

  /**
   * Asks the control plane whether it relays model requests. When it does,
   * requests go there with the person's session and this desktop needs no
   * model key of its own.
   */
  async function refreshGateway(): Promise<void> {
    const before = state.orgModel?.model;
    const server = (process.env.KAELVIK_SERVER_URL ?? "").replace(/\/+$/, "");
    if (server === "" || host.account.token === undefined) {
      // Signed out or no control plane: there is definitively no gateway.
      state.orgModel = undefined;
      state.orgRestricted = false;
      state.orgEmbedding = undefined;
    } else {
      try {
        const response = await fetch(`${server}/v1/llm/info`, {
          headers: {
            authorization: `Bearer ${host.account.token}`,
            "accept-language": currentLocale(),
            ...projectHeader(),
          },
          signal: AbortSignal.timeout(10_000),
        });
        if (response.ok) {
          // Only a definitive answer replaces what is known: a network failure or a
          // control-plane error keeps the last answer, so a restricted project never
          // silently falls back to a model of the person's own mid-outage.
          const body = (await response.json()) as {
            enabled?: boolean;
            model?: string;
            contextTokens?: number;
            models?: unknown;
            restricted?: boolean;
            embedding?: { model?: unknown };
          };
          state.orgRestricted = body.restricted === true;
          state.orgEmbedding =
            typeof body.embedding?.model === "string" ? body.embedding.model : undefined;
          if (body.enabled === true && typeof body.model === "string") {
            const models = Array.isArray(body.models)
              ? (body.models as Record<string, unknown>[]).flatMap((item) =>
                  typeof item.id === "string"
                    ? [
                        {
                          id: item.id,
                          name: typeof item.name === "string" ? item.name : item.id,
                          contextTokens: Number(item.contextTokens) || 128_000,
                          inputPrice: Number(item.inputPrice) || 0,
                          outputPrice: Number(item.outputPrice) || 0,
                          cacheReadPrice: Number(item.cacheReadPrice) || 0,
                          cacheWritePrice: Number(item.cacheWritePrice) || 0,
                          ...(item.protocol === "anthropic"
                            ? { protocol: "anthropic" as const }
                            : {}),
                        },
                      ]
                    : [],
                )
              : [];
            state.orgModel = {
              model: body.model,
              contextTokens: Number(body.contextTokens) || 128_000,
              models,
            };
          } else {
            state.orgModel = undefined;
          }
        }
      } catch {}
    }
    if (before !== state.orgModel?.model) host.emit({ type: "auth", state: host.account.state });
  }

  /** Mints the signed-in member's connector credential for one policy-declared server (ADR 0082). */
  function mintConnectorToken(server: string): Promise<{ token: string; expiresAt: number }> {
    return controlPlane("POST", "/v1/connectors/tokens", { server });
  }

  /** Calls the control plane as the signed-in person and returns the answer, or throws what it said. */
  async function controlPlane<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const server = (process.env.KAELVIK_SERVER_URL ?? "").replace(/\/+$/, "");
    const response = await fetch(`${server}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${host.account.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const parsed = (await response.json().catch(() => ({}))) as T & { message?: string };
    if (!response.ok) {
      throw new Error(parsed.message ?? `control plane answered ${response.status}`);
    }
    return parsed;
  }

  /**
   * Tells the security core whether work can be submitted for review. It can
   * when someone is signed in to a control plane that issues credentials for a
   * code host; the credential then goes from the control plane to the core for
   * one push, and the pull request is opened by the control plane.
   */
  async function refreshGit(): Promise<void> {
    let hostName: string | undefined;
    if (host.policySync.configured && host.account.token !== undefined) {
      try {
        const info = await controlPlane<{ enabled: boolean; host?: string }>("GET", "/v1/git/info");
        if (info.enabled && typeof info.host === "string") hostName = info.host;
      } catch {
        // Unreachable or signed out: nothing can be submitted for now.
      }
    }
    state.gitHost =
      hostName === undefined
        ? undefined
        : {
            host: hostName,
            credential: async (repo) => {
              let answer = await controlPlane<{ token?: string; approval?: OrgApproval }>(
                "POST",
                "/v1/git/credentials",
                { repo },
              );
              // The project asked for another member's go-ahead: wait for their decision,
              // then ask again. A dead request is asked about every few seconds.
              for (let waited = 0; answer.approval !== undefined; waited += 5000) {
                if (waited >= 15 * 60 * 1000) {
                  throw new Error(t("main.submit.timeout"));
                }
                await new Promise((done) => setTimeout(done, 5000));
                const now = await controlPlane<OrgApproval>(
                  "GET",
                  `/v1/approvals/${answer.approval.id}`,
                ).catch(() => undefined);
                if (now?.status === "denied") {
                  throw new Error(
                    t("main.submit.rejected", { by: now.decidedBy ?? t("main.submit.admin") }),
                  );
                }
                if (now?.status === "pending") continue;
                answer = await controlPlane<{ token?: string; approval?: OrgApproval }>(
                  "POST",
                  "/v1/git/credentials",
                  { repo },
                );
              }
              if (answer.token === undefined) throw new Error(t("main.submit.noToken"));
              return answer.token;
            },
            openPullRequest: async (submission) =>
              (await controlPlane<{ url: string }>("POST", "/v1/git/pull-requests", submission))
                .url,
          };
    for (const core of host.cores()) await core.setGitHost(state.gitHost).catch(() => undefined);
  }

  function clientFor(
    profile: Pick<
      ModelProfile,
      | "baseUrl"
      | "model"
      | "apiKey"
      | "effort"
      | "protocol"
      | "maxOutputTokens"
      | "vision"
      | "name"
      | "transport"
    >,
  ): ModelClient {
    const limit =
      profile.maxOutputTokens === undefined ? {} : { maxOutputTokens: profile.maxOutputTokens };
    if (profile.protocol === "anthropic") {
      const client = createAnthropicClient({
        baseUrl: profile.baseUrl,
        model: profile.model,
        ...(profile.effort ? { effort: profile.effort } : {}),
        ...limit,
        vision: profile.vision === true,
        fetch,
        headers: { "x-api-key": profile.apiKey, "anthropic-version": "2023-06-01" },
      });
      if (profile.name !== undefined) client.name = profile.name;
      return client;
    }
    const openAiOptions = {
      baseUrl: profile.baseUrl,
      model: profile.model,
      ...(profile.effort ? { effort: profile.effort } : {}),
      ...limit,
      vision: profile.vision === true,
      fetch: profile.transport ?? fetch,
      headers: { authorization: `Bearer ${profile.apiKey}` },
    };
    const client =
      profile.protocol === "openai-responses"
        ? createOpenAiResponsesClient(openAiOptions)
        : createOpenAiCompatibleClient(openAiOptions);
    if (profile.name !== undefined) client.name = profile.name;
    return client;
  }

  /** The model this conversation's next request goes to; `effort` overrides the profile's own. */
  function model(
    effort?: "low" | "medium" | "high",
    modelId?: string,
    maxOutputTokens?: number,
  ): ModelClient | undefined {
    if (state.orgModel !== undefined && host.account.token !== undefined) {
      const gatewayUrl = `${(process.env.KAELVIK_SERVER_URL ?? "").replace(/\/+$/, "")}/v1/llm`;
      // Names the gateway model the person picked; the control plane decides whether they may use it.
      const selected =
        modelId === undefined || gatewayModel()?.id === modelId
          ? gatewayModel()
          : state.orgModel.models.find((item) => item.id === modelId);
      if (!selected) return undefined;
      const chosen = selected.id;
      const limit = maxOutputTokens === undefined ? {} : { maxOutputTokens };
      const headers = {
        authorization: `Bearer ${host.account.token}`,
        "accept-language": currentLocale(),
        ...projectHeader(),
      };
      // A model the upstream speaks the Messages protocol for is asked in it:
      // the relay passes the native cache breakpoints and signed thinking through.
      if (selected.protocol === "anthropic") {
        return createAnthropicClient({
          ...limit,
          baseUrl: gatewayUrl,
          model: chosen,
          ...(effort === undefined ? {} : { effort }),
          fetch,
          headers,
        });
      }
      return createOpenAiCompatibleClient({
        ...limit,
        baseUrl: gatewayUrl,
        model: chosen,
        ...(effort === undefined ? {} : { effort }),
        fetch,
        headers,
      });
    }
    // A restricted project never falls back to a model of the person's own while
    // they are signed in: the gateway's answer covers outside models too.
    if (state.orgRestricted && host.account.token !== undefined) return undefined;
    const profile =
      modelId === undefined ? host.settings.profile("main") : host.settings.byId(modelId);
    return profile === undefined
      ? undefined
      : clientFor({
          ...profile,
          ...(effort === undefined ? {} : { effort }),
          ...(maxOutputTokens === undefined
            ? {}
            : {
                maxOutputTokens: Math.min(
                  maxOutputTokens,
                  profile.maxOutputTokens ?? maxOutputTokens,
                ),
              }),
        });
  }

  /** Backup models the run moves to when the main one keeps failing; an organization's gateway covers its own outages. */
  function fallbackModels(effort?: "low" | "medium" | "high") {
    if ((state.orgModel !== undefined || state.orgRestricted) && host.account.token !== undefined)
      return [];
    return host.settings.backups("main").map((profile) => ({
      client: clientFor(effort === undefined ? profile : { ...profile, effort }),
      profile,
    }));
  }

  /**
   * The embedding model code search may send this project's code to, if any
   * (ADR 0030). Signed in to a control plane that relays models — or in a
   * restricted project — it is the organization's relayed one or none: the
   * control plane only relays a restricted project to an internal model.
   * Otherwise it is the profile the person gave the embedding job; under a
   * signed policy its host must also be on the organization's network list.
   * With none, the search ranks by keywords and symbol names and sends nothing.
   */
  function embedder(core: CoreGateway): Embedder | undefined {
    if (host.account.token !== undefined && (state.orgModel !== undefined || state.orgRestricted)) {
      if (state.orgEmbedding === undefined) return undefined;
      return createOpenAiEmbedder({
        baseUrl: `${(process.env.KAELVIK_SERVER_URL ?? "").replace(/\/+$/, "")}/v1/llm`,
        model: state.orgEmbedding,
        fetch,
        headers: {
          authorization: `Bearer ${host.account.token}`,
          "accept-language": currentLocale(),
          ...projectHeader(),
        },
      });
    }
    const profile = host.settings.assigned("embedding");
    if (profile === undefined) return undefined;
    const own = createOpenAiEmbedder({
      baseUrl: profile.baseUrl,
      model: profile.model,
      fetch,
      headers: { authorization: `Bearer ${profile.apiKey}` },
    });
    if (!host.policy().signed) return own;
    return {
      id: own.id,
      destination: own.destination,
      async embed(texts, signal) {
        const url = `${profile.baseUrl}/embeddings`;
        if (!(await core.networkAllows(new URL(url).hostname, url))) {
          throw new Error(`${new URL(url).host} is not on the organization's network list`);
        }
        return own.embed(texts, signal);
      },
    };
  }

  /** The model that writes summaries, when the person has given that job to a different one. */
  function summaryModel(): ModelClient | undefined {
    if (state.orgModel !== undefined && host.account.token !== undefined) return undefined;
    const [main, summary] = [host.settings.profile("main"), host.settings.profile("summary")];
    return summary === undefined || summary.id === main?.id ? undefined : clientFor(summary);
  }

  /** The model's input window. Set KAELVIK_MODEL_CONTEXT_TOKENS when the model's differs from the default. */
  function contextWindow(): number {
    if (state.orgModel !== undefined && host.account.token !== undefined) {
      return gatewayModel()?.contextTokens ?? state.orgModel.contextTokens;
    }
    return host.settings.profile("main")?.contextTokens ?? 128_000;
  }

  return {
    state,
    controlPlane,
    mintConnectorToken,
    refreshGateway,
    refreshGit,
    projectHeader,
    gatewayModel,
    clientFor,
    model,
    fallbackModels,
    embedder,
    summaryModel,
    contextWindow,
  };
}
