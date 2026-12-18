import type { GitCredential } from "@kaelvik/protocol";
import { Body, Controller, Get, HttpCode, Inject, Post, Req, UseGuards } from "@nestjs/common";
import { ApprovalsService } from "./approvals.service.js";
import { AuditService } from "./audit.service.js";
import { ApiError } from "./errors.js";
import { type CodeHost, GitHostError } from "./github-app.js";
import { UserGuard, type WithCaller } from "./guards.js";
import { ProjectsService, projectKey } from "./projects.service.js";
import { ReviewService } from "./review.service.js";

/** The app to act as on the code host, or nothing when none is configured. */
export const GIT_APP = Symbol("git app");
export interface GitSettings {
  app: CodeHost | undefined;
  /** The host repositories live on, e.g. `github.com`. */
  host: string;
}

const text = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.trim() !== "" && value.length <= max ? value : undefined;
const branchName = (value: unknown): string | undefined => {
  const name = text(value, 200);
  return name !== undefined &&
    !name.startsWith("-") &&
    !name.includes("..") &&
    /^[A-Za-z0-9._/-]+$/.test(name)
    ? name
    : undefined;
};

@Controller("v1/git")
@UseGuards(UserGuard)
export class GitController {
  constructor(
    @Inject(GIT_APP) private readonly git: GitSettings,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ProjectsService) private readonly projects: ProjectsService,
    @Inject(ApprovalsService) private readonly approvals: ApprovalsService,
    @Inject(ReviewService) private readonly reviews: ReviewService,
  ) {}

  #app(): CodeHost {
    if (this.git.app === undefined) {
      throw new ApiError(
        404,
        "git_disabled",
        "This server does not issue credentials for a code host.",
      );
    }
    return this.git.app;
  }

  /** Runs a request to the code host, turning its refusals into ones the desktop can show. */
  async #asking<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      // Already worded for the desktop, e.g. that no app is configured.
      if (error instanceof ApiError) throw error;
      if (error instanceof GitHostError) {
        throw new ApiError(error.status, "code_host_refused", error.message, error.status >= 500);
      }
      throw new ApiError(502, "code_host_unreachable", (error as Error).message, true);
    }
  }

  /** The repository in the canonical case projects and review jobs compare. */
  #repository(value: unknown): string | undefined {
    const given = text(value, 200);
    return given === undefined ? undefined : (projectKey(given) ?? given.toLowerCase());
  }

  /** Refuses unless the person may change the repository: it is not a project, or they maintain or develop it. */
  async #mayChange(org: string, repo: string, request: WithCaller): Promise<void> {
    const user = request.caller?.user;
    const project = user === undefined ? undefined : await this.projects.roleIn(org, repo, user);
    if (project !== undefined && project.role !== "maintainer" && project.role !== "developer") {
      await this.audit.record(org, request.caller?.label ?? "", {
        tool: "git",
        target: repo,
        decision: "denied",
        detail: `project role: ${project.role}`,
      });
      throw new ApiError(
        403,
        "not_a_developer",
        `You cannot submit to ${repo}: your role in that project does not allow changes.`,
      );
    }
  }

  /** Whether submissions are possible through this server, and to which host. */
  /** Whether submitting here waits for an approval: the project asks for it, or the
   * repository is no registered project while the organization registers others —
   * then nobody's role vouches for it and an administrator answers instead. */
  async #submissionNeedsApproval(
    org: string,
    repo: string,
    user: { id: string; role: "admin" | "member"; capabilities?: readonly string[] },
  ): Promise<boolean> {
    if (await this.projects.needsApproval(org, repo)) return true;
    if ((await this.projects.roleIn(org, repo, user)) !== undefined) return false;
    return (await this.projects.count(org)) > 0;
  }

  @Get("info")
  info(): { enabled: boolean; host?: string } {
    return this.git.app === undefined ? { enabled: false } : { enabled: true, host: this.git.host };
  }

  /** A credential that can push to one repository, for as short a time as the code host allows — or the approval it waits on. */
  @Post("credentials")
  @HttpCode(200)
  async credentials(@Req() request: WithCaller, @Body() body: unknown): Promise<GitCredential> {
    const { org, label } = request.caller ?? { org: "", label: "" };
    const repo = this.#repository((body as { repo?: unknown } | null)?.repo);
    if (repo === undefined) {
      throw new ApiError(400, "invalid_request", "repo is required");
    }
    await this.#mayChange(org, repo, request);
    const user = request.caller?.user;
    if (user !== undefined && (await this.#submissionNeedsApproval(org, repo, user))) {
      const approval = await this.approvals.ask(
        org,
        { id: user.id, login: user.login },
        "submit",
        repo,
        `提交 ${repo} 供评审`,
      );
      if (approval.status === "pending") {
        await this.audit.record(org, label, {
          tool: "approval",
          target: `submit ${repo}`,
          decision: "asked",
        });
        return { approval };
      }
      // "used": a member approved it, and the approval was spent marking that.
    }
    const issued = await this.#asking(() => this.#app().token(repo, Date.now()));
    // Recorded before it is handed over: who can push where, and until when.
    await this.audit.record(org, label, {
      tool: "git",
      target: repo,
      decision: "credential",
      detail: `expires ${new Date(issued.expiresAt).toISOString()}`,
    });
    return issued;
  }

  /** Opens the pull request for a branch the desktop has pushed. */
  @Post("pull-requests")
  @HttpCode(200)
  async pullRequest(@Req() request: WithCaller, @Body() body: unknown): Promise<{ url: string }> {
    const { org, label } = request.caller ?? { org: "", label: "" };
    const given = (body ?? {}) as Record<string, unknown>;
    const repo = this.#repository(given.repo);
    const branch = branchName(given.branch);
    const title = text(given.title, 200);
    const requestedBase = typeof given.base === "string" ? given.base : "";
    const base = requestedBase === "" ? "" : branchName(requestedBase);
    if (repo === undefined || branch === undefined || title === undefined || base === undefined) {
      throw new ApiError(400, "invalid_request", "repo, branch, base and title are required");
    }
    await this.#mayChange(org, repo, request);
    const description = typeof given.body === "string" ? given.body.slice(0, 20_000) : "";
    const opened = await this.#asking(() =>
      this.#app().openPullRequest(
        repo,
        {
          branch,
          base,
          title,
          // The app opens it, so the request says who asked.
          body: `${description}\n\n---\nSubmitted by @${label} through Kaelvik.`,
        },
        Date.now(),
      ),
    );
    await this.audit.record(org, label, {
      tool: "git",
      target: `${repo} ${branch}`,
      decision: "pull_request",
      detail: opened.url,
    });
    const user = request.caller?.user;
    const commit =
      typeof given.commit === "string" && /^[0-9a-f]{40,64}$/i.test(given.commit)
        ? given.commit.toLowerCase()
        : opened.commit;
    if (user !== undefined && opened.ours) {
      // Review is asynchronous after this durable enqueue, and a model or
      // code-host problem must not turn the already opened PR into a submission failure.
      await this.reviews
        .enqueue(org, user, {
          repo,
          branch,
          base: opened.base,
          title,
          url: opened.url,
          target: opened.target,
          baseCommit: opened.baseCommit,
          commit,
        })
        .catch((error: unknown) =>
          this.audit.record(org, label, {
            tool: "review",
            target: `${repo} ${branch}`,
            decision: "queue_failed",
            detail: error instanceof Error ? error.message.slice(0, 200) : "could not queue review",
          }),
        );
    }
    return { url: opened.url };
  }
}
