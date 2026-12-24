import { createHash } from "node:crypto";
import type { GroupExecutionMode, GroupExecutionTarget, GroupTask } from "../groups.js";
import { ctx, runForProject } from "./context.js";
import { projectVersion } from "./group-project-version.js";
import type { Host } from "./host.js";
import { t } from "./i18n.js";
import {
  abortMeetingExecution,
  type ExecutionUpdate,
  getMeetingTaskStatus,
  MeetingExecutionError,
  startMeetingExecution,
} from "./meeting-execution.js";
import { meetingCatalog, meetingGuard } from "./meeting-model.js";
import { git } from "./worktrees.js";

const writing = (mode: GroupExecutionMode) => mode === "write" || mode === "execute";

export function groupExecutionTarget(
  host: Host,
  project: string,
  mode: GroupExecutionMode,
  memberModel: string,
): Promise<GroupExecutionTarget> {
  return runForProject(project, async () => {
    const policy = host.policy();
    const info = host.info();
    const catalog = meetingCatalog(host);
    const profile = host.settings.byId(memberModel);
    const model = catalog.models.find((m) => m.id === memberModel);
    let baseline = "";
    let branch = "";
    let clean = false;
    let status: string | undefined;
    try {
      baseline = (await git(project, ["rev-parse", "HEAD"])).trim();
      branch = (await git(project, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
      status = (await git(project, ["status", "--porcelain", "--untracked-files=all"])).trim();
      clean = !status;
    } catch {
      // Writing always requires a reviewable git baseline.
    }
    const workspaceVersion =
      status === undefined
        ? undefined
        : await projectVersion(project, { branch, baseline, status });
    const role = policy.project?.role;
    return {
      branch,
      baseline,
      ...(workspaceVersion ? { workspaceVersion } : {}),
      policy: policy.version,
      approval: host.approval(),
      modelId: memberModel,
      modelName: model?.name ?? memberModel,
      available: Boolean(
        project &&
          ctx().workspace === project &&
          host.storing() &&
          model &&
          role !== "none" &&
          (!writing(mode) ||
            (baseline &&
              branch &&
              branch !== "HEAD" &&
              clean &&
              role !== "reader" &&
              !policy.degraded)) &&
          (mode !== "write" || catalog.writable) &&
          (mode !== "execute" || !policy.managed),
      ),
      // An unchanged alias is insufficient when its endpoint, credentials, or deployment changed.
      authority: createHash("sha256")
        .update(
          JSON.stringify([
            host.account.user?.id ?? "",
            host.serverAtStart.url,
            host.serverAtStart.policyKey,
            policy,
            info.viaGateway,
            info.viaGateway ? host.orgModel() : profile && { ...profile, apiKey: undefined },
          ]),
        )
        .digest("hex"),
    };
  });
}

async function reviewHash(
  host: Host,
  project: string,
  sessionId: string,
  mode: GroupExecutionMode,
) {
  let patch: string;
  if (mode === "execute") {
    const tree = await host.worktrees.of(sessionId);
    if (!tree || tree.workspace !== project) throw new MeetingExecutionError(t("meeting.stale"));
    patch = (await host.worktrees.diff(tree)).patch;
  } else {
    const trees = (await host.subagentTrees.list(sessionId)).filter(
      (row) => row.manualReview && row.workspace === project,
    );
    const tree = trees[0];
    if (trees.length !== 1 || !tree) throw new MeetingExecutionError(t("meeting.stale"));
    patch = await host.subagentTrees.patch(tree);
  }
  return createHash("sha256").update(patch).digest("hex");
}

export type GroupExecutionUpdate = ExecutionUpdate & { resultVersion?: string };

async function completedVersion(project: string, target?: GroupExecutionTarget) {
  const observed = await projectVersion(project);
  return observed && observed === target?.workspaceVersion ? observed : undefined;
}

export interface GroupExecutionRequest {
  project: string;
  mode: GroupExecutionMode;
  taskId: string;
  sessionId: string;
  text: string;
  tokenLimit?: number;
  target: GroupExecutionTarget;
}

export async function startGroupExecution(
  host: Host,
  request: GroupExecutionRequest,
  done: (update: GroupExecutionUpdate) => void,
  assertScope?: () => void,
) {
  const { project, mode, target, sessionId, taskId, text } = request;
  const verify = async () => {
    assertScope?.();
    const current = await groupExecutionTarget(host, project, mode, target.modelId);
    if (
      !current.available ||
      Object.keys({ ...current, ...target }).some(
        (key) =>
          current[key as keyof GroupExecutionTarget] !== target[key as keyof GroupExecutionTarget],
      )
    )
      throw new MeetingExecutionError(t("meeting.stale"));
    assertScope?.();
  };
  await verify();
  if (writing(mode)) await host.marks.bindGroupExecution(sessionId, mode, target);
  return startMeetingExecution(
    host,
    {
      project,
      mode,
      sessionId,
      taskId,
      text: meetingGuard(host).mask(text),
      branch: mode === "execute",
      modelId: target.modelId,
      group: true,
      ...(request.tokenLimit !== undefined ? { tokenLimit: request.tokenLimit } : {}),
    },
    async (update) => {
      const status = mode === "execute" && update.status === "done" ? "review" : update.status;
      if (status === "review") {
        try {
          const hash = await reviewHash(host, project, sessionId, mode);
          await host.marks.bindGroupReview(sessionId, hash);
        } catch {
          done({ ...update, status: "failed", result: t("meeting.stale") });
          return;
        }
      }
      const resultVersion = status === "done" ? await completedVersion(project, target) : undefined;
      done({
        ...update,
        status,
        result: meetingGuard(host).mask(update.result),
        ...(resultVersion ? { resultVersion } : {}),
      });
    },
    verify,
  );
}

export async function groupExecutionStatus(
  host: Host,
  project: string,
  sessionId: string,
  task: Pick<GroupTask, "id" | "status" | "mode" | "target">,
): Promise<GroupExecutionUpdate | undefined> {
  return runForProject(project, async () => {
    const update = await getMeetingTaskStatus(host, project, sessionId, task);
    const mark = (await host.marks.all())[sessionId];
    if (task.mode === "write" || task.mode === "execute") {
      if (mark?.meetingReview === "merged")
        return {
          sessionId,
          status: "done",
          result: t("meeting.run.merged"),
          ...(mark.groupExecution?.resultVersion
            ? { resultVersion: mark.groupExecution.resultVersion }
            : {}),
        };
      if (mark?.meetingReview === "discarded")
        return {
          sessionId,
          status: "failed",
          result: t("meeting.run.discarded"),
        };
      if (task.mode === "execute" && update?.status === "done") {
        const tree = await host.worktrees.of(sessionId);
        if (tree?.workspace === project)
          return { ...update, status: "review", result: meetingGuard(host).mask(update.result) };
      }
    }
    if (!update) return undefined;
    const resultVersion =
      update.status === "done" && task.status === "running"
        ? await completedVersion(project, task.target)
        : undefined;
    return {
      ...update,
      result: meetingGuard(host).mask(update.result),
      ...(resultVersion ? { resultVersion } : {}),
    };
  });
}

export const abortGroupExecution = abortMeetingExecution;

/** Both approvals and review use a fresh target. A changed project is not silently rebased. */
export async function verifyGroupReview(
  host: Host,
  project: string,
  sessionId: string,
): Promise<boolean> {
  const binding = (await host.marks.all())[sessionId]?.groupExecution;
  if (!binding) return false;
  const current = await groupExecutionTarget(host, project, binding.mode, binding.target.modelId);
  if (
    !current.available ||
    Object.keys({ ...current, ...binding.target }).some(
      (key) =>
        current[key as keyof GroupExecutionTarget] !==
        binding.target[key as keyof GroupExecutionTarget],
    )
  )
    throw new MeetingExecutionError(t("meeting.stale"));
  if (
    !binding.reviewHash ||
    binding.reviewHash !== (await reviewHash(host, project, sessionId, binding.mode))
  )
    throw new MeetingExecutionError(t("meeting.stale"));
  return true;
}
