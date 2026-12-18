import {
  type CiVerdict,
  type CloneCredential,
  type CodeHost,
  GitHostError,
  limitedText,
  type OpenedPullRequest,
  type ReviewSnapshot,
} from "./github-app.js";

export interface GiteaOptions {
  /**
   * A personal access token of a service account allowed to open pull requests
   * and review them. It stays on the server; desktops never see it. The same
   * token mints the short-lived task tokens, because Gitea accepts it in the
   * password place of basic authentication.
   */
  serverToken: string;
  /** The API's address, normally `<gitea>/api/v1`. */
  apiUrl: string;
  fetch?: typeof fetch;
  /** How long a minted task token may live before the control plane revokes it. Tests may shorten it. */
  tokenLifetimeMs?: number;
}

const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;
const TOKEN_LIFETIME = 55 * 60 * 1000;

/**
 * Acts on Gitea through a server-held service account. Gitea has no project
 * access tokens and no token expiry, so the confinement differs from GitLab's
 * in two honest ways: a minted token reaches every repository the service
 * account can, and revocation by the control plane is the only bound on its
 * life — a control plane that dies first leaves it valid. A dedicated service
 * account per organization is therefore the recommended shape, and orphaned
 * `kaelvik-*` tokens should be cleaned up when one is found.
 *
 * The API is GitHub-shaped: pull requests, reviews, and a `.diff` download
 * that carries the whole patch as text, which is what the pinned review reads.
 */
export class GiteaHost implements CodeHost {
  readonly #options: GiteaOptions;
  readonly #fetch: typeof fetch;
  readonly #lifetime: number;
  #serviceLogin: string | undefined;

  constructor(options: GiteaOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
    this.#lifetime = options.tokenLifetimeMs ?? TOKEN_LIFETIME;
  }

  async #call(
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<{ status: number; text: string; body: unknown }> {
    const response = await this.#fetch(`${this.#options.apiUrl}${path}`, {
      method,
      headers: {
        authorization: `token ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
    const limited = await limitedText(response, 5_000_000);
    if (limited.truncated) {
      throw new GitHostError(502, "The code host returned a response too large to trust.");
    }
    const text = limited.text;
    let parsed: unknown;
    try {
      parsed = text === "" ? {} : JSON.parse(text);
    } catch {
      parsed = {};
    }
    return { status: response.status, text, body: parsed };
  }

  /** Minting tokens asks for basic authentication; Gitea accepts the token as the password. */
  async #mintCall(
    method: string,
    path: string,
    login: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const response = await this.#fetch(`${this.#options.apiUrl}${path}`, {
      method,
      headers: {
        authorization: `Basic ${Buffer.from(`${login}:${this.#options.serverToken}`).toString("base64")}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
    const limited = await limitedText(response, 5_000_000);
    if (limited.truncated) {
      throw new GitHostError(502, "The code host returned a response too large to trust.");
    }
    let parsed: unknown;
    try {
      parsed = limited.text === "" ? {} : JSON.parse(limited.text);
    } catch {
      parsed = {};
    }
    return { status: response.status, body: parsed };
  }

  /** The API path for a repository: Gitea keeps owner and name separate. */
  #repo(repo: string): string {
    if (!REPO.test(repo)) {
      throw new GitHostError(400, "That is not a repository name.");
    }
    return `/repos/${repo}`;
  }

  /** The service account's login, cached because it does not change. */
  async #serviceAccount(): Promise<string> {
    if (this.#serviceLogin !== undefined) return this.#serviceLogin;
    const answer = await this.#call("GET", "/user", this.#options.serverToken);
    const login = (answer.body as { login?: unknown }).login;
    if (answer.status !== 200 || typeof login !== "string") {
      throw new GitHostError(
        502,
        "The code host would not say which service account this server uses.",
      );
    }
    this.#serviceLogin = login;
    return login;
  }

  /** Mints a scoped task token and schedules its revocation, the only bound Gitea tokens have. */
  async #minted(
    purpose: string,
    scopes: string[],
    now: number,
  ): Promise<{ token: string; expiresAt: number }> {
    const login = await this.#serviceAccount();
    const issued = await this.#mintCall("POST", `/users/${login}/tokens`, login, {
      name: `kaelvik-${purpose}-${now}`,
      scopes,
    });
    const body = issued.body as { id?: unknown; sha1?: unknown; message?: unknown };
    if (issued.status === 403 || issued.status === 401) {
      throw new GitHostError(
        403,
        "The service account cannot mint task tokens. Gitea needs a token that is allowed basic authentication.",
      );
    }
    if (issued.status !== 201 || typeof body.sha1 !== "string") {
      throw new GitHostError(
        502,
        `The code host answered ${issued.status} when asked for a credential${typeof body.message === "string" ? `: ${body.message}` : "."}`,
      );
    }
    if (typeof body.id === "number") {
      const timer = setTimeout(() => void this.#revoke(login, body.id as number), this.#lifetime);
      timer.unref?.();
    }
    return { token: body.sha1, expiresAt: now + this.#lifetime };
  }

  /** Best-effort revocation of a task token the control plane minted. */
  async #revoke(login: string, id: number): Promise<void> {
    await this.#mintCall("DELETE", `/users/${login}/tokens/${id}`, login).catch(() => undefined);
  }

  /** A repository-writing task token, valid until the control plane revokes it. */
  async token(_repo: string, now: number): Promise<{ token: string; expiresAt: number }> {
    return this.#minted("submit", ["write:repository"], now);
  }

  /** A read-only task token for cloning, with the instance address derived from the API's. */
  async cloneCredential(_repo: string, now: number): Promise<CloneCredential> {
    const minted = await this.#minted("clone", ["read:repository"], now);
    const host = this.#options.apiUrl.replace(/\/api\/v1\/?$/, "");
    const header = `Basic ${Buffer.from(`kaelvik:${minted.token}`).toString("base64")}`;
    return { url: `${host}/${_repo}.git`, header, expiresAt: minted.expiresAt };
  }

  /** Validates the shape of one pull-request object Gitea returned. */
  #pullShape(
    value: unknown,
    ours: boolean,
  ): OpenedPullRequest & { title: string; state: string; branch: string } {
    const request = value as {
      number?: unknown;
      html_url?: unknown;
      title?: unknown;
      state?: unknown;
      head?: { sha?: unknown; ref?: unknown };
      base?: { sha?: unknown; ref?: unknown };
    };
    if (
      typeof request.number !== "number" ||
      typeof request.html_url !== "string" ||
      typeof request.title !== "string" ||
      typeof request.head?.sha !== "string" ||
      typeof request.head?.ref !== "string" ||
      typeof request.base?.sha !== "string" ||
      typeof request.base?.ref !== "string"
    ) {
      throw new GitHostError(502, "The code host returned a pull request without its commits.");
    }
    return {
      target: String(request.number),
      url: request.html_url,
      title: request.title,
      state: typeof request.state === "string" ? request.state : "open",
      branch: request.head.ref,
      commit: request.head.sha.toLowerCase(),
      base: request.base.ref,
      baseCommit: request.base.sha.toLowerCase(),
      ours,
    };
  }

  /** Reads one exact pull request by number. */
  async #exactPullRequest(
    repo: string,
    target: string,
  ): Promise<(OpenedPullRequest & { title: string; state: string; branch: string }) | undefined> {
    const number = Number(target);
    if (!Number.isSafeInteger(number) || number <= 0) {
      throw new GitHostError(500, "The pull request target is not usable.");
    }
    const answer = await this.#call(
      "GET",
      `${this.#repo(repo)}/pulls/${number}`,
      this.#options.serverToken,
    );
    if (answer.status === 404) return undefined;
    if (answer.status !== 200) {
      throw new GitHostError(
        502,
        `The code host answered ${answer.status} when asked for the pull request.`,
      );
    }
    const login = await this.#serviceAccount();
    const author = (answer.body as { user?: { login?: unknown } }).user?.login;
    return this.#pullShape(answer.body, author === login);
  }

  /** Opens a pull request for `branch`, or returns the one already open for it. */
  async openPullRequest(
    repo: string,
    request: { branch: string; base: string; title: string; body: string },
    _now: number,
  ): Promise<OpenedPullRequest> {
    let base = request.base;
    const project = this.#repo(repo);
    if (base === "") {
      const found = await this.#call("GET", project, this.#options.serverToken);
      const body = found.body as { default_branch?: unknown };
      base = typeof body.default_branch === "string" ? body.default_branch : "main";
    }
    const created = await this.#call("POST", `${project}/pulls`, this.#options.serverToken, {
      title: request.title,
      head: request.branch,
      base,
      body: request.body,
    });
    const createdBody = created.body as { number?: unknown; message?: unknown };
    if (created.status === 201 && typeof createdBody.number === "number") {
      const exact = await this.#exactPullRequest(repo, String(createdBody.number));
      if (exact !== undefined) return { ...exact, ours: true };
    }
    if (created.status === 409 || created.status === 400 || created.status === 422) {
      const open = await this.#call(
        "GET",
        `${project}/pulls?state=open`,
        this.#options.serverToken,
      );
      if (open.status === 200 && Array.isArray(open.body)) {
        const login = await this.#serviceAccount();
        let foreign: OpenedPullRequest | undefined;
        for (const value of open.body) {
          const candidate = value as {
            number?: unknown;
            head?: { ref?: unknown };
            base?: { ref?: unknown };
            user?: { login?: unknown };
          };
          if (
            typeof candidate.number !== "number" ||
            candidate.head?.ref !== request.branch ||
            candidate.base?.ref !== base
          )
            continue;
          const exact = await this.#exactPullRequest(repo, String(candidate.number));
          if (exact === undefined) continue;
          if (candidate.user?.login === login) return exact;
          foreign ??= exact;
        }
        if (foreign !== undefined) return { ...foreign, ours: false };
      }
      throw new GitHostError(
        422,
        `The code host would not open a pull request from ${request.branch} into ${base}: ${typeof createdBody.message === "string" ? createdBody.message : "it gave no reason"}.`,
      );
    }
    throw new GitHostError(
      502,
      `The code host answered ${created.status} when asked to open the pull request.`,
    );
  }

  /** The deterministic diff of one exact pull request, read through Gitea's patch download. */
  async pullRequestSnapshot(
    repo: string,
    target: string,
    _now: number,
  ): Promise<ReviewSnapshot | undefined> {
    const before = await this.#exactPullRequest(repo, target);
    if (before === undefined || before.state !== "open") return undefined;
    const patch = await this.#call(
      "GET",
      `${this.#repo(repo)}/pulls/${target}.diff`,
      this.#options.serverToken,
    );
    if (patch.status !== 200 || patch.text === "") {
      throw new GitHostError(
        502,
        `The code host answered ${patch.status} when asked for the pinned pull request diff.`,
      );
    }
    const cap = 2_000_000;
    const diff =
      patch.text.length > cap
        ? `${patch.text.slice(0, cap)}
[Kaelvik: diff truncated at 2 MB while reading it]
`
        : patch.text;
    const after = await this.#exactPullRequest(repo, target);
    if (
      after === undefined ||
      after.state !== "open" ||
      after.commit !== before.commit ||
      after.baseCommit !== before.baseCommit
    ) {
      throw new GitHostError(409, "The pull request moved while its diff was being read.");
    }
    return {
      url: before.url,
      title: before.title,
      commit: before.commit,
      diff,
      target,
      branch: before.branch,
      base: before.base,
      baseCommit: before.baseCommit,
    };
  }

  /** Whether a prior attempt already published the review carrying this job's marker. */
  async hasPullRequestComment(
    repo: string,
    target: string,
    marker: string,
    _now: number,
  ): Promise<boolean> {
    const listed = await this.#call(
      "GET",
      `${this.#repo(repo)}/pulls/${target}/reviews`,
      this.#options.serverToken,
    );
    if (listed.status !== 200 || !Array.isArray(listed.body)) {
      throw new GitHostError(
        502,
        `The code host answered ${listed.status} when asked whether the review was already posted.`,
      );
    }
    return listed.body.some((value) => {
      const body = (value as { body?: unknown }).body;
      return typeof body === "string" && body.includes(marker);
    });
  }

  /** Adds one review comment after revalidating the reviewed head. */
  async commentOnPullRequest(
    repo: string,
    target: string,
    body: string,
    _now: number,
    commit: string,
  ): Promise<void> {
    const current = await this.#exactPullRequest(repo, target);
    if (current === undefined || current.state !== "open" || current.commit !== commit) {
      throw new GitHostError(409, "The pull request moved before the review could be posted.");
    }
    const commented = await this.#call(
      "POST",
      `${this.#repo(repo)}/pulls/${target}/reviews`,
      this.#options.serverToken,
      { body, event: "COMMENT" },
    );
    if (commented.status !== 200 && commented.status !== 201) {
      throw new GitHostError(
        502,
        `The code host answered ${commented.status} when asked to comment on the pull request.`,
      );
    }
  }

  /** The combined commit status; failing contexts name themselves for the fix prompt. */
  async ciStatus(repo: string, commit: string, _now: number): Promise<CiVerdict> {
    if (!/^[0-9a-f]{40}$/i.test(commit)) {
      throw new GitHostError(400, "That is not a commit name.");
    }
    const answer = await this.#call(
      "GET",
      `${this.#repo(repo)}/commits/${commit}/status`,
      this.#options.serverToken,
    );
    if (answer.status !== 200) {
      throw new GitHostError(
        502,
        `The code host answered ${answer.status} when asked for the commit's status.`,
      );
    }
    const combined = answer.body as {
      state?: unknown;
      statuses?: unknown;
    };
    const state = typeof combined.state === "string" ? combined.state : "";
    const contexts = (Array.isArray(combined.statuses) ? combined.statuses : []).map((value) => {
      const status = value as { context?: unknown; state?: unknown; description?: unknown };
      return {
        context: typeof status.context === "string" ? status.context : "check",
        state: typeof status.state === "string" ? status.state : "",
        description: typeof status.description === "string" ? status.description : "",
      };
    });
    if (contexts.length === 0 && state === "") {
      return { state: "unknown", summary: "no checks reported" };
    }
    const failing = contexts.filter((ctx) => ctx.state === "failure" || ctx.state === "error");
    if (state === "failure" || state === "error" || failing.length > 0) {
      return {
        state: "failing",
        summary: (failing.length === 0
          ? [`status: ${state}`]
          : failing.map(
              (ctx) =>
                `${ctx.context}: ${ctx.state}${ctx.description === "" ? "" : ` — ${ctx.description}`}`,
            )
        )
          .join("\n")
          .slice(0, 1_500),
      };
    }
    if (state === "pending" || contexts.some((ctx) => ctx.state === "pending")) {
      return { state: "pending", summary: "commit statuses pending" };
    }
    return { state: "passing", summary: `${contexts.length} commit status(es) successful` };
  }
}
