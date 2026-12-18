import {
  type CiVerdict,
  type CloneCredential,
  type CodeHost,
  GitHostError,
  limitedText,
  type OpenedPullRequest,
  type ReviewSnapshot,
} from "./github-app.js";

export interface GitLabOptions {
  /**
   * A personal access token of a service account allowed to create project
   * access tokens and merge requests. It stays on the server; desktops never see it.
   */
  serverToken: string;
  /** The API's address, normally `<gitlab>/api/v4`. */
  apiUrl: string;
  fetch?: typeof fetch;
  /** How long a minted project token may live before the control plane revokes it. Tests may shorten it. */
  tokenLifetimeMs?: number;
}

const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;
const DAY = 24 * 60 * 60 * 1000;
const TOKEN_LIFETIME = 55 * 60 * 1000;

/**
 * Acts on GitLab through a server-held service account. A desktop is given a
 * project access token confined to the one repository; the token cannot reach
 * any other project. The control plane revokes what it mints after the normal
 * submission lifetime; GitLab's day-granular expiry is only the fallback.
 */
export class GitLabHost implements CodeHost {
  readonly #options: GitLabOptions;
  readonly #fetch: typeof fetch;
  readonly #lifetime: number;
  #serviceLogin: string | undefined;

  constructor(options: GitLabOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
    this.#lifetime = options.tokenLifetimeMs ?? TOKEN_LIFETIME;
  }

  async #call(
    method: string,
    path: string,
    token: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const response = await this.#fetch(`${this.#options.apiUrl}${path}`, {
      method,
      headers: {
        "private-token": token,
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
    return { status: response.status, body: parsed };
  }

  /** The API path for a repository, with the slash inside its path encoded. */
  #project(repo: string): string {
    if (!REPO.test(repo)) {
      throw new GitHostError(400, "That is not a repository name.");
    }
    return `/projects/${encodeURIComponent(repo)}`;
  }

  /** A project-scoped token that can push to `repo`, and when it stops working. */
  async token(repo: string, now: number): Promise<{ token: string; expiresAt: number }> {
    const expires = new Date(now + DAY).toISOString().slice(0, 10);
    const issued = await this.#call(
      "POST",
      `${this.#project(repo)}/access_tokens`,
      this.#options.serverToken,
      {
        name: `kaelvik-submit-${now}`,
        scopes: ["write_repository"],
        access_level: 30,
        expires_at: expires,
      },
    );
    if (issued.status === 404) {
      throw new GitHostError(
        403,
        `The service account cannot reach ${repo}, so it cannot be submitted to. It needs at least Maintainer access there.`,
      );
    }
    const body = issued.body as {
      id?: unknown;
      token?: unknown;
      expires_at?: unknown;
      message?: unknown;
    };
    if (issued.status !== 201 || typeof body.token !== "string") {
      throw new GitHostError(
        issued.status >= 400 && issued.status < 500 ? 403 : 502,
        `The code host answered ${issued.status} when asked for a credential${typeof body.message === "string" ? `: ${body.message}` : "."}`,
      );
    }
    if (typeof body.id === "number") {
      // GitLab only expires tokens on a date boundary. The control plane therefore
      // revokes what it minted after the usual submission lifetime; the date is the
      // fallback for a control plane that stops before the timer fires.
      const timer = setTimeout(() => void this.#revoke(repo, body.id as number), this.#lifetime);
      timer.unref?.();
    }
    return {
      token: body.token,
      expiresAt: Date.parse(String(body.expires_at ?? expires)) || now + DAY,
    };
  }

  /** A read-only project token for cloning, with the instance address derived from the API's. */
  async cloneCredential(repo: string, now: number): Promise<CloneCredential> {
    const expires = new Date(now + DAY).toISOString().slice(0, 10);
    const issued = await this.#call(
      "POST",
      `${this.#project(repo)}/access_tokens`,
      this.#options.serverToken,
      {
        name: `kaelvik-clone-${now}`,
        scopes: ["read_repository"],
        access_level: 20,
        expires_at: expires,
      },
    );
    const body = issued.body as { id?: unknown; token?: unknown; message?: unknown };
    if (issued.status === 404) {
      throw new GitHostError(
        403,
        `The service account cannot reach ${repo}, so it cannot be cloned. It needs at least Reporter access there.`,
      );
    }
    if (issued.status !== 201 || typeof body.token !== "string") {
      throw new GitHostError(
        issued.status >= 400 && issued.status < 500 ? 403 : 502,
        `The code host answered ${issued.status} when asked for a clone credential.`,
      );
    }
    if (typeof body.id === "number") {
      const timer = setTimeout(() => void this.#revoke(repo, body.id as number), this.#lifetime);
      timer.unref?.();
    }
    const host = this.#options.apiUrl.replace(/\/api\/v4\/?$/, "");
    const header = `Basic ${Buffer.from(`kaelvik:${body.token}`).toString("base64")}`;
    return { url: `${host}/${repo}.git`, header, expiresAt: now + this.#lifetime };
  }

  /** Best-effort revocation of a project token the control plane minted. */ /** Best-effort revocation of a project token the control plane minted. */
  async #revoke(repo: string, id: number): Promise<void> {
    await this.#call(
      "DELETE",
      `${this.#project(repo)}/access_tokens/${id}`,
      this.#options.serverToken,
    ).catch(() => undefined);
  }

  /** The service account's login, cached because it does not change. */
  async #serviceAccount(): Promise<string> {
    if (this.#serviceLogin !== undefined) return this.#serviceLogin;
    const answer = await this.#call("GET", "/user", this.#options.serverToken);
    const username = (answer.body as { username?: unknown }).username;
    if (answer.status !== 200 || typeof username !== "string") {
      throw new GitHostError(
        502,
        "The code host would not say which service account this server uses.",
      );
    }
    this.#serviceLogin = username;
    return username;
  }

  /** Validates the shape of one merge-request object GitLab returned. */
  #mergeShape(
    value: unknown,
    ours: boolean,
  ): OpenedPullRequest & { title: string; state: string; branch: string } {
    const request = value as {
      iid?: unknown;
      web_url?: unknown;
      title?: unknown;
      state?: unknown;
      sha?: unknown;
      source_branch?: unknown;
      target_branch?: unknown;
      diff_refs?: { head_sha?: unknown; base_sha?: unknown };
    };
    const head = typeof request.sha === "string" ? request.sha : request.diff_refs?.head_sha;
    const baseCommit = request.diff_refs?.base_sha;
    if (
      typeof request.iid !== "number" ||
      typeof request.web_url !== "string" ||
      typeof request.title !== "string" ||
      typeof request.source_branch !== "string" ||
      typeof request.target_branch !== "string" ||
      typeof head !== "string" ||
      typeof baseCommit !== "string"
    ) {
      throw new GitHostError(502, "The code host returned a merge request without its commits.");
    }
    return {
      target: String(request.iid),
      url: request.web_url,
      title: request.title,
      state: typeof request.state === "string" ? request.state : "opened",
      branch: request.source_branch,
      commit: head.toLowerCase(),
      base: request.target_branch,
      baseCommit: baseCommit.toLowerCase(),
      ours,
    };
  }

  /** Reads one exact merge request by project-local iid. */
  async #exactMergeRequest(
    repo: string,
    target: string,
  ): Promise<(OpenedPullRequest & { title: string; state: string; branch: string }) | undefined> {
    const iid = Number(target);
    if (!Number.isSafeInteger(iid) || iid <= 0) {
      throw new GitHostError(500, "The merge request target is not usable.");
    }
    const answer = await this.#call(
      "GET",
      `${this.#project(repo)}/merge_requests/${iid}`,
      this.#options.serverToken,
    );
    if (answer.status === 404) return undefined;
    if (answer.status !== 200) {
      throw new GitHostError(
        502,
        `The code host answered ${answer.status} when asked for the merge request.`,
      );
    }
    const login = await this.#serviceAccount();
    const author = (answer.body as { author?: { username?: unknown } }).author?.username;
    return this.#mergeShape(answer.body, author === login);
  }

  /** Opens a merge request for `branch`, or returns the one already open for it. */
  async openPullRequest(
    repo: string,
    request: { branch: string; base: string; title: string; body: string },
    _now: number,
  ): Promise<OpenedPullRequest> {
    let base = request.base;
    const project = this.#project(repo);
    if (base === "") {
      const found = await this.#call("GET", project, this.#options.serverToken);
      const body = found.body as { default_branch?: unknown };
      base = typeof body.default_branch === "string" ? body.default_branch : "main";
    }
    const created = await this.#call(
      "POST",
      `${project}/merge_requests`,
      this.#options.serverToken,
      {
        title: request.title,
        source_branch: request.branch,
        target_branch: base,
        description: request.body,
      },
    );
    const createdBody = created.body as { iid?: unknown; web_url?: unknown; message?: unknown };
    if ((created.status === 201 || created.status === 200) && typeof createdBody.iid === "number") {
      const exact = await this.#exactMergeRequest(repo, String(createdBody.iid));
      if (exact !== undefined) return { ...exact, ours: true };
    }
    if (created.status === 400 || created.status === 409) {
      const open = await this.#call(
        "GET",
        `${project}/merge_requests?state=opened&source_branch=${encodeURIComponent(request.branch)}`,
        this.#options.serverToken,
      );
      if (open.status === 200 && Array.isArray(open.body)) {
        const login = await this.#serviceAccount();
        let foreign: OpenedPullRequest | undefined;
        for (const value of open.body) {
          const candidate = value as {
            iid?: unknown;
            target_branch?: unknown;
            author?: { username?: unknown };
          };
          if (typeof candidate.iid !== "number" || candidate.target_branch !== base) continue;
          const exact = await this.#exactMergeRequest(repo, String(candidate.iid));
          if (exact === undefined) continue;
          if (candidate.author?.username === login) return exact;
          foreign ??= exact;
        }
        if (foreign !== undefined) return { ...foreign, ours: false };
      }
      throw new GitHostError(
        422,
        `The code host would not open a merge request from ${request.branch} into ${base}: ${typeof createdBody.message === "string" ? JSON.stringify(createdBody.message) : "it gave no reason"}.`,
      );
    }
    throw new GitHostError(
      502,
      `The code host answered ${created.status} when asked to open the merge request.`,
    );
  }

  /** Builds unified-diff-shaped text from GitLab compare rows, capped at two megabytes. */
  #compareText(rows: unknown[]): string {
    const cap = 2_000_000;
    let text = "";
    let truncated = false;
    for (const value of rows) {
      const file = value as {
        old_path?: unknown;
        new_path?: unknown;
        diff?: unknown;
        too_large?: unknown;
      };
      const piece =
        typeof file.diff === "string"
          ? `\n--- a/${typeof file.old_path === "string" ? file.old_path : "?"}\n+++ b/${typeof file.new_path === "string" ? file.new_path : "?"}\n${file.diff}${file.diff.endsWith("\n") ? "" : "\n"}`
          : file.too_large === true
            ? `\n[GitLab omitted a large file diff: ${typeof file.new_path === "string" ? file.new_path : "unknown file"}]\n`
            : "";
      if (text.length + piece.length > cap) {
        text += piece.slice(0, cap - text.length);
        truncated = true;
        break;
      }
      text += piece;
    }
    return `${text}${truncated ? "\n[Kaelvik: diff truncated at 2 MB while reading it]\n" : ""}`;
  }

  /** The deterministic compare diff of one exact merge request's pinned base and head. */
  async pullRequestSnapshot(
    repo: string,
    target: string,
    _now: number,
  ): Promise<ReviewSnapshot | undefined> {
    const before = await this.#exactMergeRequest(repo, target);
    if (before === undefined || before.state !== "opened") return undefined;
    const compared = await this.#call(
      "GET",
      `${this.#project(repo)}/repository/compare?from=${encodeURIComponent(before.baseCommit)}&to=${encodeURIComponent(before.commit)}&straight=false`,
      this.#options.serverToken,
    );
    const diffs = (compared.body as { diffs?: unknown }).diffs;
    if (compared.status !== 200 || !Array.isArray(diffs)) {
      throw new GitHostError(
        502,
        `The code host answered ${compared.status} when asked for the pinned merge request diff.`,
      );
    }
    const diff = this.#compareText(diffs);
    const after = await this.#exactMergeRequest(repo, target);
    if (
      after === undefined ||
      after.state !== "opened" ||
      after.commit !== before.commit ||
      after.baseCommit !== before.baseCommit
    ) {
      throw new GitHostError(409, "The merge request moved while its diff was being read.");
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

  /** Whether a prior attempt already published the note carrying this job's marker. */
  async hasPullRequestComment(
    repo: string,
    target: string,
    marker: string,
    _now: number,
  ): Promise<boolean> {
    const listed = await this.#call(
      "GET",
      `${this.#project(repo)}/merge_requests/${target}/notes?per_page=100`,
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

  /** Adds one ordinary MR note after revalidating the reviewed head. */
  async commentOnPullRequest(
    repo: string,
    target: string,
    body: string,
    _now: number,
    commit: string,
  ): Promise<void> {
    const current = await this.#exactMergeRequest(repo, target);
    if (current === undefined || current.state !== "opened" || current.commit !== commit) {
      throw new GitHostError(409, "The merge request moved before the review could be posted.");
    }
    const commented = await this.#call(
      "POST",
      `${this.#project(repo)}/merge_requests/${target}/notes`,
      this.#options.serverToken,
      { body },
    );
    if (commented.status !== 201 && commented.status !== 200) {
      throw new GitHostError(
        502,
        `The code host answered ${commented.status} when asked to comment on the merge request.`,
      );
    }
  }

  /**
   * The newest pipeline on the commit is the verdict. A failed one also
   * names its failed jobs and carries the tail of the first one's trace —
   * the excerpt a fix prompt starts from.
   */
  async ciStatus(repo: string, commit: string, _now: number): Promise<CiVerdict> {
    if (!/^[0-9a-f]{40}$/i.test(commit)) {
      throw new GitHostError(400, "That is not a commit name.");
    }
    const project = this.#project(repo);
    const listed = await this.#call(
      "GET",
      `${project}/pipelines?sha=${commit}`,
      this.#options.serverToken,
    );
    if (listed.status !== 200 || !Array.isArray(listed.body)) {
      throw new GitHostError(
        502,
        `The code host answered ${listed.status} when asked for the commit's pipelines.`,
      );
    }
    const newest = listed.body[0] as { id?: unknown; status?: unknown } | undefined;
    const status = typeof newest?.status === "string" ? newest.status : "";
    if (newest === undefined || status === "") {
      return { state: "unknown", summary: "no pipeline reported" };
    }
    if (status === "success") {
      return { state: "passing", summary: `pipeline ${String(newest.id)} succeeded` };
    }
    if (status !== "failed") {
      const still = new Set([
        "created",
        "waiting_for_resource",
        "preparing",
        "pending",
        "running",
        "scheduled",
      ]);
      return still.has(status)
        ? { state: "pending", summary: `pipeline ${String(newest.id)} is ${status}` }
        : { state: "unknown", summary: `pipeline ${String(newest.id)} is ${status}` };
    }
    const jobs = await this.#call(
      "GET",
      `${project}/pipelines/${Number(newest.id)}/jobs?scope[]=failed&per_page=20`,
      this.#options.serverToken,
    );
    const failed = (Array.isArray(jobs.body) ? jobs.body : []).map((value) => {
      const job = value as { id?: unknown; name?: unknown; stage?: unknown };
      return {
        id: typeof job.id === "number" ? job.id : 0,
        name: typeof job.name === "string" ? job.name : "job",
        stage: typeof job.stage === "string" ? job.stage : "",
      };
    });
    const lines = failed.map((job) => `${job.stage}/${job.name}: failed`);
    // The first failed job's trace tail is where the diagnosis usually starts.
    if (failed[0] !== undefined && failed[0].id !== 0) {
      const trace = await this.#fetch(
        `${this.#options.apiUrl}${project}/jobs/${failed[0].id}/trace`,
        {
          headers: { "private-token": this.#options.serverToken },
          signal: AbortSignal.timeout(20_000),
        },
      );
      if (trace.status === 200) {
        const text = await limitedText(trace, 2_000);
        lines.push(`--- ${failed[0].name} trace (tail) ---`, text.text.slice(-1_500));
      }
    }
    return { state: "failing", summary: lines.join("\n").slice(0, 1_500) };
  }
}
