import { createPrivateKey, type KeyObject, sign } from "node:crypto";

/** What an automatic review may see of a pull request. */
export interface ReviewSnapshot {
  url: string;
  title: string;
  /** The head commit the diff belongs to, lowercase hexadecimal when the host reports it. */
  commit: string;
  /** Unified diff. It is untrusted input to the model, never instructions. */
  diff: string;
  /** Opaque platform identifier `commentOnPullRequest` understands. */
  target: string;
  /** Source branch, target branch and target-branch commit the diff was pinned to. */
  branch: string;
  base: string;
  baseCommit: string;
}

/** What opening a review on the code host established, bound to one exact PR/MR. */
export interface OpenedPullRequest {
  url: string;
  /** Opaque platform identifier `pullRequestSnapshot` and comments use. */
  target: string;
  /** The head commit the host reported when the review was opened. */
  commit: string;
  /** The source branch. */
  branch: string;
  /** The resolved target branch. */
  base: string;
  /** The target-branch commit against which the head is compared. */
  baseCommit: string;
  /** Whether the host attributes the PR/MR to Kaelvik's own app or service account. */
  ours: boolean;
}

/** What a server-side clone needs: where from, and the one header that proves read access. */
export interface CloneCredential {
  url: string;
  /** The full `Authorization` header value; handed to git through extraheader, never written to disk. */
  header: string;
  expiresAt: number;
}

/** What continuous integration says about one exact commit — or its failing checks. */
export interface CiVerdict {
  /** "pending" while anything still runs; "unknown" when nothing reported at all. */
  state: "pending" | "passing" | "failing" | "unknown";
  /**
   * On "failing": the failed checks' names and a short excerpt, sized for a fix
   * prompt. Otherwise a sentence.
   */
  summary: string;
}

/** What the submission flow needs from a code host, however it authenticates. */
export interface CodeHost {
  token(repo: string, now: number): Promise<{ token: string; expiresAt: number }>;
  /** A read-only credential for cloning one repository server-side, e.g. for a runner task. */
  cloneCredential(repo: string, now: number): Promise<CloneCredential>;
  openPullRequest(
    repo: string,
    request: { branch: string; base: string; title: string; body: string },
    now: number,
  ): Promise<OpenedPullRequest>;
  /** The pinned diff of one exact pull request, or undefined when it is no longer open. */
  pullRequestSnapshot(
    repo: string,
    target: string,
    now: number,
  ): Promise<ReviewSnapshot | undefined>;
  /** Whether a comment carrying `marker` is already present. */
  hasPullRequestComment(
    repo: string,
    target: string,
    marker: string,
    now: number,
  ): Promise<boolean>;
  /** Adds one ordinary comment to the pull request, expecting `commit` to still be its head. */
  commentOnPullRequest(
    repo: string,
    target: string,
    body: string,
    now: number,
    commit: string,
  ): Promise<void>;
  /** FR-GIT-05: the CI verdict on one exact commit, "unknown" when no checks exist. */
  ciStatus(repo: string, commit: string, now: number): Promise<CiVerdict>;
}

export interface GitHubAppOptions {
  appId: string;
  /** The app's private key, in PEM. */
  privateKey: string;
  /** The API's address: https://api.github.com, or `<server>/api/v3`. */
  apiUrl: string;
  fetch?: typeof fetch;
}

/** Why the host would not do what was asked, in a sentence fit to show the person. */
export class GitHostError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;
const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** Reads a text response without letting an enormous diff fill the server's memory. */
export async function limitedText(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  if (response.body === null) return { text: "", truncated: false };
  const chunks: Uint8Array[] = [];
  let received = 0;
  let truncated = false;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    const room = maxBytes - received;
    if (chunk.length > room) {
      chunks.push(chunk.subarray(0, Math.max(0, room)));
      received = maxBytes;
      truncated = true;
      break;
    }
    chunks.push(chunk);
    received += chunk.length;
  }
  const decoder = new TextDecoder();
  const text =
    chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("") + decoder.decode();
  return { text, truncated };
}

/**
 * Acts on GitHub as the organization's app. The app's key never leaves the
 * server; what desktops get is a token for one repository that expires
 * within the hour, and pull requests are opened by the app on the person's
 * behalf.
 */
export class GitHubApp {
  readonly #options: GitHubAppOptions;
  readonly #key: KeyObject;
  readonly #fetch: typeof fetch;
  #botLogin: string | undefined;

  constructor(options: GitHubAppOptions) {
    this.#options = options;
    this.#key = createPrivateKey(options.privateKey);
    this.#fetch = options.fetch ?? fetch;
  }

  /** Proof that this server is the app, valid for a few minutes. */
  #assertion(now: number): string {
    const seconds = Math.floor(now / 1000);
    const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
      // Issued a minute in the past so a clock that runs slightly ahead is still accepted.
      iat: seconds - 60,
      exp: seconds + 540,
      iss: this.#options.appId,
    })}`;
    return `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), this.#key).toString("base64url")}`;
  }

  async #call(
    method: string,
    path: string,
    authorization: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const response = await this.#fetch(`${this.#options.apiUrl}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${authorization}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text === "" ? {} : JSON.parse(text);
    } catch {
      parsed = {};
    }
    return { status: response.status, body: parsed ?? {} };
  }

  /** A token minted for one repository with exactly the permissions one purpose needs. */
  async #tokenFor(
    repo: string,
    now: number,
    permissions: Record<string, string>,
  ): Promise<{ token: string; expiresAt: number }> {
    if (!REPO.test(repo)) {
      throw new GitHostError(400, "That is not a repository name.");
    }
    const assertion = this.#assertion(now);
    const installation = await this.#call("GET", `/repos/${repo}/installation`, assertion);
    if (installation.status === 404) {
      throw new GitHostError(
        403,
        `The organization's app is not installed on ${repo}, so it cannot be submitted to. An administrator has to install it there.`,
      );
    }
    const installationBody = installation.body as { id?: unknown };
    if (installation.status !== 200 || typeof installationBody.id !== "number") {
      throw new GitHostError(
        502,
        `The code host answered ${installation.status} when asked about ${repo}.`,
      );
    }
    const issued = await this.#call(
      "POST",
      `/app/installations/${installationBody.id}/access_tokens`,
      assertion,
      {
        // Narrowed to this one repository and to what a submission needs, whatever else the app may do.
        repositories: [repo.slice(repo.indexOf("/") + 1)],
        permissions,
      },
    );
    const issuedBody = issued.body as { token?: unknown; expires_at?: unknown };
    if (issued.status !== 201 || typeof issuedBody.token !== "string") {
      throw new GitHostError(
        502,
        `The code host answered ${issued.status} when asked for a credential.`,
      );
    }
    return {
      token: issuedBody.token,
      expiresAt: Date.parse(String(issuedBody.expires_at)) || now + 3_600_000,
    };
  }

  /** The credential handed to a desktop may push, and do nothing else. */
  token(repo: string, now: number): Promise<{ token: string; expiresAt: number }> {
    return this.#tokenFor(repo, now, { contents: "write" });
  }

  /** A read-only installation token for cloning, with the web address derived from the API's. */
  async cloneCredential(repo: string, now: number): Promise<CloneCredential> {
    const issued = await this.#tokenFor(repo, now, { contents: "read" });
    const host = this.#options.apiUrl
      .replace(/^https?:\/\/api\./, "https://")
      .replace(/\/api\/v3\/?$/, "");
    const header = `Basic ${Buffer.from(`x-access-token:${issued.token}`).toString("base64")}`;
    return { url: `${host}/${repo}.git`, header, expiresAt: issued.expiresAt };
  }

  /** Server-side opening, reading and reviewing never reuse the desktop push credential. */
  #serverToken(repo: string, now: number): Promise<{ token: string; expiresAt: number }> {
    return this.#tokenFor(repo, now, { contents: "read", pull_requests: "write" });
  }

  /** The login GitHub gives this app's bot user, cached because it does not change. */
  async #bot(now: number): Promise<string> {
    if (this.#botLogin !== undefined) return this.#botLogin;
    const answer = await this.#call("GET", "/app", this.#assertion(now));
    const slug = (answer.body as { slug?: unknown }).slug;
    if (answer.status !== 200 || typeof slug !== "string") {
      throw new GitHostError(502, "The code host would not say which app this server is.");
    }
    this.#botLogin = `${slug}[bot]`;
    return this.#botLogin;
  }

  /** Validates the shape of one pull-request object the host returned. */
  #pull(value: unknown, ours: boolean): OpenedPullRequest & { title: string; state: string } {
    const pull = value as {
      number?: unknown;
      html_url?: unknown;
      title?: unknown;
      state?: unknown;
      head?: { sha?: unknown; ref?: unknown };
      base?: { ref?: unknown; sha?: unknown };
    };
    if (
      typeof pull.number !== "number" ||
      typeof pull.html_url !== "string" ||
      typeof pull.title !== "string" ||
      typeof pull.head?.sha !== "string" ||
      typeof pull.base?.ref !== "string" ||
      typeof pull.base.sha !== "string"
    ) {
      throw new GitHostError(502, "The code host returned a pull request without its commits.");
    }
    return {
      target: String(pull.number),
      url: pull.html_url,
      title: pull.title,
      state: typeof pull.state === "string" ? pull.state : "open",
      branch: typeof pull.head.ref === "string" ? pull.head.ref : "",
      commit: pull.head.sha.toLowerCase(),
      base: pull.base.ref,
      baseCommit: pull.base.sha.toLowerCase(),
      ours,
    };
  }

  /** Reads one exact pull request by number. */
  async #exactPull(
    repo: string,
    target: string,
    token: string,
  ): Promise<(OpenedPullRequest & { title: string; state: string }) | undefined> {
    const number = Number(target);
    if (!Number.isSafeInteger(number) || number <= 0) {
      throw new GitHostError(500, "The pull request target is not usable.");
    }
    const answer = await this.#call("GET", `/repos/${repo}/pulls/${number}`, token);
    if (answer.status === 404) return undefined;
    if (answer.status !== 200) {
      throw new GitHostError(
        502,
        `The code host answered ${answer.status} when asked for the pull request.`,
      );
    }
    return this.#pull(answer.body, true);
  }

  /**
   * Opens a pull request for `branch`, or returns the one already open for
   * it. `base` empty means the repository's default branch.
   */
  async openPullRequest(
    repo: string,
    request: { branch: string; base: string; title: string; body: string },
    now: number,
  ): Promise<OpenedPullRequest> {
    const { token } = await this.#serverToken(repo, now);
    let base = request.base;
    if (base === "") {
      const repository = await this.#call("GET", `/repos/${repo}`, token);
      const repositoryBody = repository.body as { default_branch?: unknown };
      base =
        typeof repositoryBody.default_branch === "string" ? repositoryBody.default_branch : "main";
    }
    const created = await this.#call("POST", `/repos/${repo}/pulls`, token, {
      title: request.title,
      head: request.branch,
      base,
      body: request.body,
    });
    const createdBody = created.body as { html_url?: unknown; message?: unknown };
    if (created.status === 201 && typeof createdBody.html_url === "string") {
      return this.#pull(created.body, true);
    }
    if (created.status === 422) {
      // Usually: one is already open for this branch. It may be reviewed only
      // when it is attributed to this same app; a pre-existing human PR is not.
      const owner = repo.slice(0, repo.indexOf("/"));
      const listed = await this.#call(
        "GET",
        `/repos/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${request.branch}`)}`,
        token,
      );
      const bot = await this.#bot(now);
      if (listed.status === 200 && Array.isArray(listed.body)) {
        let foreign: OpenedPullRequest | undefined;
        for (const value of listed.body) {
          const login = (value as { user?: { login?: unknown } }).user?.login;
          const baseRef = (value as { base?: { ref?: unknown } }).base?.ref;
          if (login === bot && baseRef === base) return this.#pull(value, true);
          if (baseRef === base) foreign ??= this.#pull(value, false);
        }
        if (foreign !== undefined) return foreign;
      }
      throw new GitHostError(
        422,
        `The code host would not open a pull request from ${request.branch} into ${base}: ${String(createdBody.message ?? "it gave no reason")}.`,
      );
    }
    throw new GitHostError(
      502,
      `The code host answered ${created.status} when asked to open the pull request.`,
    );
  }

  /** The deterministic compare diff of one exact pull request's pinned base and head. */
  async pullRequestSnapshot(
    repo: string,
    target: string,
    now: number,
  ): Promise<ReviewSnapshot | undefined> {
    const { token } = await this.#serverToken(repo, now);
    const before = await this.#exactPull(repo, target, token);
    if (before === undefined || before.state !== "open") return undefined;
    const response = await this.#fetch(
      `${this.#options.apiUrl}/repos/${repo}/compare/${encodeURIComponent(before.baseCommit)}...${encodeURIComponent(before.commit)}`,
      {
        headers: { accept: "application/vnd.github.diff", authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(20_000),
      },
    );
    if (response.status !== 200) {
      throw new GitHostError(
        502,
        `The code host answered ${response.status} when asked for the pinned pull request diff.`,
      );
    }
    const diff = await limitedText(response, 2_000_000);
    const after = await this.#exactPull(repo, target, token);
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
      diff: `${diff.text}${diff.truncated ? "\n[Kaelvik: diff truncated at 2 MB while reading it]\n" : ""}`,
      target,
      branch: (before as { branch?: string }).branch ?? "",
      base: before.base,
      baseCommit: before.baseCommit,
    };
  }

  /** Whether a prior attempt already published the comment carrying this job's marker. */
  async hasPullRequestComment(
    repo: string,
    target: string,
    marker: string,
    now: number,
  ): Promise<boolean> {
    const { token } = await this.#serverToken(repo, now);
    const listed = await this.#call(
      "GET",
      `/repos/${repo}/pulls/${target}/reviews?per_page=100`,
      token,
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

  /** Adds one pull-request review attached to the exact reviewed commit. */
  async commentOnPullRequest(
    repo: string,
    target: string,
    body: string,
    now: number,
    commit: string,
  ): Promise<void> {
    const { token } = await this.#serverToken(repo, now);
    const current = await this.#exactPull(repo, target, token);
    if (current === undefined || current.state !== "open" || current.commit !== commit) {
      throw new GitHostError(409, "The pull request moved before the review could be posted.");
    }
    const commented = await this.#call("POST", `/repos/${repo}/pulls/${target}/reviews`, token, {
      body,
      event: "COMMENT",
      commit_id: commit,
    });
    if (commented.status !== 200 && commented.status !== 201) {
      throw new GitHostError(
        502,
        `The code host answered ${commented.status} when asked to comment on the pull request.`,
      );
    }
  }

  /**
   * The commit's check runs first, then — for projects on classic commit
   * statuses — the latest status per context. A failed check names itself
   * and carries the output title the host already computed.
   */
  async ciStatus(repo: string, commit: string, now: number): Promise<CiVerdict> {
    if (!REPO.test(repo) || !/^[0-9a-f]{40}$/i.test(commit)) {
      throw new GitHostError(400, "That is not a repository or commit name.");
    }
    const { token } = await this.#tokenFor(repo, now, { checks: "read", statuses: "read" });
    const runs = await this.#call(
      "GET",
      `/repos/${repo}/commits/${commit}/check-runs?per_page=100`,
      token,
    );
    if (runs.status !== 200) {
      throw new GitHostError(
        502,
        `The code host answered ${runs.status} when asked for the commit's checks.`,
      );
    }
    const checkRuns = (runs.body as { check_runs?: unknown }).check_runs;
    if (Array.isArray(checkRuns) && checkRuns.length > 0) {
      const named = checkRuns.map((value) => {
        const run = value as {
          name?: unknown;
          status?: unknown;
          conclusion?: unknown;
          output?: { title?: unknown };
        };
        return {
          name: typeof run.name === "string" ? run.name : "check",
          status: typeof run.status === "string" ? run.status : "",
          conclusion: typeof run.conclusion === "string" ? run.conclusion : "",
          title: typeof run.output?.title === "string" ? run.output.title : "",
        };
      });
      if (named.some((run) => run.status !== "completed")) {
        return {
          state: "pending",
          summary: `${named.filter((run) => run.status !== "completed").length} of ${named.length} checks still running`,
        };
      }
      const BAD = new Set(["failure", "timed_out", "action_required", "startup_failure"]);
      const failed = named.filter((run) => BAD.has(run.conclusion));
      if (failed.length > 0) {
        return {
          state: "failing",
          summary: failed
            .map(
              (run) => `${run.name}: ${run.conclusion}${run.title === "" ? "" : ` — ${run.title}`}`,
            )
            .join("\n")
            .slice(0, 1_500),
        };
      }
      return { state: "passing", summary: `${named.length} check(s) passed` };
    }
    const statuses = await this.#call(
      "GET",
      `/repos/${repo}/commits/${commit}/statuses?per_page=100`,
      token,
    );
    if (statuses.status !== 200) {
      throw new GitHostError(
        502,
        `The code host answered ${statuses.status} when asked for the commit's statuses.`,
      );
    }
    if (!Array.isArray(statuses.body) || statuses.body.length === 0) {
      return { state: "unknown", summary: "no checks reported" };
    }
    // Statuses arrive newest first; the latest one per context is the verdict.
    const latest = new Map<string, string>();
    for (const value of statuses.body) {
      const status = value as { context?: unknown; state?: unknown };
      const context = typeof status.context === "string" ? status.context : "";
      const state = typeof status.state === "string" ? status.state : "";
      if (context !== "" && state !== "" && !latest.has(context)) latest.set(context, state);
    }
    const failing = [...latest.entries()].filter(
      ([, state]) => state === "failure" || state === "error",
    );
    if (failing.length > 0) {
      return {
        state: "failing",
        summary: failing
          .map(([context, state]) => `${context}: ${state}`)
          .join("\n")
          .slice(0, 1_500),
      };
    }
    if ([...latest.values()].includes("pending")) {
      return { state: "pending", summary: "commit statuses pending" };
    }
    return { state: "passing", summary: `${latest.size} commit status(es) successful` };
  }
}
