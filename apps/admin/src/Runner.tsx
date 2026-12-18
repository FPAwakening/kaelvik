import type { MessageKey } from "@kaelvik/i18n";
import type { Project, RunnerTask, SessionUser } from "@kaelvik/protocol";
import {
  App,
  Button,
  Checkbox,
  Descriptions,
  Drawer,
  Flex,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Tag,
  Typography,
} from "antd";
import { useState } from "react";
import { api, type RunnerSchedule } from "./api.js";
import { locale, t } from "./i18n.js";
import { ReadError, useRead } from "./read.js";
import { runnerDelay, running } from "./runner-status.js";
import { PageHeader, RecordTable, SurfaceCard } from "./ui.js";

const when = (ms: number | null) => (ms === null ? "—" : new Date(ms).toLocaleString(locale));

const STATUS: Record<RunnerTask["status"], { color: string; text: MessageKey }> = {
  pending: { color: "gold", text: "admin.rv.pending" },
  cloning: { color: "processing", text: "admin.rn.cloning" },
  running: { color: "processing", text: "admin.rv.running" },
  done: { color: "default", text: "admin.rv.done" },
  failed: { color: "red", text: "admin.rv.failed" },
  cancelled: { color: "default", text: "admin.rn.cancelled" },
};

const VERIFICATION: Record<
  NonNullable<RunnerTask["verification"]>,
  { color: string; text: MessageKey }
> = {
  passed: { color: "green", text: "verify.row.passed" },
  failed: { color: "red", text: "verify.row.failed" },
  blocked: { color: "orange", text: "admin.rn.blocked" },
  not_run: { color: "default", text: "admin.rn.notRun" },
  unknown: { color: "default", text: "admin.rn.unknown" },
};

type Submission = NonNullable<RunnerTask["submission"]>;
const SUBMISSION: Record<Submission["status"], { color: string; text: MessageKey }> = {
  checking: { color: "processing", text: "admin.rn.checking" },
  awaiting_approval: { color: "gold", text: "admin.ap.pending" },
  approved: { color: "processing", text: "admin.ap.approved" },
  pushing: { color: "processing", text: "admin.rn.pushing" },
  opened: { color: "green", text: "admin.rn.opened" },
  denied: { color: "red", text: "admin.ap.denied" },
  expired: { color: "default", text: "admin.ap.expired" },
  failed: { color: "red", text: "admin.rn.submitFailed" },
};

/** FR-GIT-05: where the submission's watched CI run stands. */
const CI_STATE: Record<Exclude<Submission["ciState"], "">, { color: string; text: MessageKey }> = {
  pending: { color: "processing", text: "admin.rn.ci.pending" },
  passing: { color: "green", text: "admin.rn.ci.passing" },
  failing: { color: "red", text: "admin.rn.ci.failing" },
  fixing: { color: "gold", text: "admin.rn.ci.fixing" },
  given_up: { color: "red", text: "admin.rn.ci.givenUp" },
  unknown: { color: "default", text: "admin.rn.ci.unknown" },
  superseded: { color: "default", text: "admin.rn.ci.superseded" },
};

/**
 * One-shot unattended tasks (ADR 0012): administrators hand a repository and
 * a prompt to the control plane, watch the run here, and read the final
 * answer. The prompt is write-only — the server never returns it.
 */
export function Runner({ me }: { me: SessionUser }) {
  const { message } = App.useApp();
  const [repo, setRepo] = useState<string>();
  const [assignee, setAssignee] = useState<string>();
  const [assigning, setAssigning] = useState<RunnerTask>();
  const [assignChoice, setAssignChoice] = useState<string>();
  const [prompt, setPrompt] = useState("");
  const [creating, setCreating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitBase, setSubmitBase] = useState("");
  const [submitTitle, setSubmitTitle] = useState("");
  const [answer, setAnswer] = useState<{ id: string; text: string } | undefined>();
  const [detailId, setDetailId] = useState<string>();
  const [drawer, setDrawer] = useState(false);
  const [scheduleView, setScheduleView] = useState(false);
  const [savingSchedule, setSavingSchedule] = useState(false);
  const [cron, setCron] = useState("0 3 * * *");
  const [schedRepo, setSchedRepo] = useState<string>();
  const [schedPrompt, setSchedPrompt] = useState("");

  const canListProjects = me.capabilities.includes("projects.manage");
  const canListMembers = me.capabilities.includes("members.manage");
  const tasks = useRead(api.runnerTasks, runnerDelay);
  const schedules = useRead(scheduleView ? api.runnerSchedules : undefined);
  const projectRead = useRead(canListProjects ? api.projects : undefined);
  const memberRead = useRead(canListMembers ? api.members : undefined);
  const projects = projectRead.data ?? [];
  const members = memberRead.data?.members ?? [];
  const current = scheduleView ? schedules : tasks;
  const detail = tasks.data?.find(({ id }) => id === detailId);

  const eligibleOptions = (selected: Project | undefined) => {
    const byId = new Map(
      (selected?.members ?? []).map((member) => [
        member.userId,
        {
          value: member.userId,
          label: `${member.login}（${member.role}）`,
        },
      ]),
    );
    for (const member of members) {
      if (member.role === "admin" && member.status === "active" && !byId.has(member.id)) {
        byId.set(member.id, {
          value: member.id,
          label: t("admin.rn.optAdmin", { login: member.login }),
        });
      }
    }
    return [...byId.values()];
  };
  const project = projects.find((candidate) => candidate.key === repo);
  const memberOptions = eligibleOptions(project);
  const assigningProject = projects.find((candidate) => candidate.key === assigning?.repo);
  const assigningOptions = eligibleOptions(assigningProject);

  const saveAssignment = async () => {
    if (assigning === undefined) return;
    try {
      await api.assignRunnerTask(assigning.id, assignChoice ?? null);
      message.success(t(assignChoice === undefined ? "admin.rn.unassigned" : "admin.rn.assigned"));
      setAssigning(undefined);
    } catch (error) {
      message.error((error as Error).message);
    }
    tasks.refresh();
  };

  const create = async () => {
    if (!repo?.trim() || prompt.trim() === "") return;
    setCreating(true);
    try {
      await api.createRunnerTask(
        repo.trim(),
        prompt.trim(),
        submitting ? { base: submitBase.trim(), title: submitTitle.trim() } : undefined,
        assignee,
      );
      setDrawer(false);
      setPrompt("");
      setAssignee(undefined);
      setSubmitting(false);
      setSubmitBase("");
      setSubmitTitle("");
      message.success(t("admin.rn.queued"));
    } catch (error) {
      message.error((error as Error).message);
    }
    setCreating(false);
    tasks.refresh();
  };

  const cancel = async (id: string) => {
    try {
      await api.cancelRunnerTask(id);
      message.success(t("admin.rn.cancelledMsg"));
    } catch (error) {
      message.error((error as Error).message);
    }
    tasks.refresh();
  };

  const showResult = async (id: string) => {
    try {
      const { result } = await api.runnerTaskResult(id);
      setAnswer({ id, text: result });
    } catch (error) {
      message.error((error as Error).message);
    }
  };

  const createSchedule = async () => {
    if (!schedRepo?.trim() || !schedPrompt.trim() || !cron.trim() || savingSchedule) return;
    setSavingSchedule(true);
    try {
      await api.createRunnerSchedule(schedRepo.trim(), schedPrompt.trim(), cron.trim());
      setSchedPrompt("");
      setDrawer(false);
      message.success(t("admin.rn.cronMade"));
      schedules.refresh();
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setSavingSchedule(false);
    }
  };

  const updateSchedule = async (row: RunnerSchedule, action: (id: string) => Promise<void>) => {
    try {
      await action(row.id);
    } catch (error) {
      message.error((error as Error).message);
    }
    schedules.refresh();
  };
  const selected = scheduleView ? schedRepo : repo;
  const selectProject = (value: string) => {
    if (scheduleView) setSchedRepo(value);
    else {
      setRepo(value);
      setAssignee(undefined);
    }
  };
  const createLabel = t(scheduleView ? "admin.rn.cronCreate" : "admin.rn.create");

  return (
    <Flex vertical gap={18}>
      <PageHeader
        icon="runner"
        title={t("admin.rn.title")}
        actions={
          <Button type="primary" onClick={() => setDrawer(true)}>
            {createLabel}
          </Button>
        }
      />
      <Flex justify="space-between" gap={8} align="center" wrap="wrap">
        <Segmented
          value={scheduleView ? "schedules" : "runs"}
          onChange={(view) => setScheduleView(view === "schedules")}
          options={[
            { value: "runs", label: t("admin.rn.runs") },
            { value: "schedules", label: t("admin.rn.schedules") },
          ]}
        />
        <Flex gap={8} align="center">
          {current.updatedAt !== undefined && (
            <Typography.Text type="secondary">
              {t("admin.rn.updated", {
                time: new Date(current.updatedAt).toLocaleTimeString(locale),
              })}
            </Typography.Text>
          )}
          <Button size="small" onClick={current.refresh} loading={current.pending && !current.data}>
            {t("home.runner.refresh")}
          </Button>
        </Flex>
      </Flex>
      <ReadError read={current} />
      <Drawer
        title={createLabel}
        size="min(490px, 100vw)"
        open={drawer}
        onClose={() => setDrawer(false)}
      >
        <Flex vertical gap={14}>
          <Typography.Text type="secondary">
            {t(scheduleView ? "admin.rn.cron" : "admin.rn.note")}
          </Typography.Text>
          <ReadError read={projectRead} />
          <Typography.Text>{t("admin.rn.project")}</Typography.Text>
          {canListProjects ? (
            <Select
              aria-label={t("admin.rn.project")}
              placeholder={t("admin.rn.repo")}
              loading={projectRead.pending}
              value={selected ?? null}
              onChange={selectProject}
              options={projects.map(({ key, name }) => ({
                value: key,
                label: `${key}（${name}）`,
              }))}
            />
          ) : (
            <Input
              aria-label={t("admin.rn.project")}
              placeholder="owner/name"
              value={selected ?? ""}
              onChange={(event) => selectProject(event.target.value)}
            />
          )}
          {scheduleView ? (
            <>
              <Input
                aria-label={t("admin.rn.cron")}
                placeholder={t("admin.rn.cronPh")}
                value={cron}
                onChange={(event) => setCron(event.target.value)}
              />
              <Input.TextArea
                rows={5}
                maxLength={8000}
                aria-label={t("admin.rn.cronPrompt")}
                placeholder={t("admin.rn.cronPrompt")}
                value={schedPrompt}
                onChange={(event) => setSchedPrompt(event.target.value)}
              />
              <Button
                type="primary"
                loading={savingSchedule}
                disabled={!schedRepo?.trim() || !schedPrompt.trim() || !cron.trim()}
                onClick={() => void createSchedule()}
              >
                {createLabel}
              </Button>
            </>
          ) : (
            <Flex vertical gap={12}>
              <ReadError read={memberRead} />
              {(canListProjects || canListMembers) && (
                <>
                  <Typography.Text>{t("admin.rn.assignTo")}</Typography.Text>
                  <Select
                    aria-label={t("admin.rn.assignTo")}
                    placeholder={t("admin.rn.none")}
                    allowClear
                    disabled={!repo?.trim() || memberOptions.length === 0}
                    value={assignee}
                    onChange={setAssignee}
                    options={memberOptions}
                  />
                </>
              )}
              <Input.TextArea
                rows={6}
                aria-label={t("admin.rn.prompt")}
                maxLength={8000}
                placeholder={t("admin.rn.prompt")}
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
              />
              <Flex gap={8} align="center" wrap="wrap">
                <Checkbox
                  checked={submitting}
                  onChange={(event) => setSubmitting(event.target.checked)}
                >
                  {t("admin.rn.submit")}
                </Checkbox>
                {submitting && (
                  <>
                    <Input
                      aria-label={t("admin.rn.base")}
                      placeholder={t("admin.rn.base")}
                      value={submitBase}
                      onChange={(event) => setSubmitBase(event.target.value)}
                    />
                    <Input
                      aria-label={t("admin.rn.reviewTitle")}
                      placeholder={t("admin.rn.reviewTitle")}
                      maxLength={200}
                      value={submitTitle}
                      onChange={(event) => setSubmitTitle(event.target.value)}
                    />
                  </>
                )}
              </Flex>
              {submitting && (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {t("admin.rn.submitNote")}
                </Typography.Text>
              )}
              <Flex justify="flex-end">
                <Button
                  type="primary"
                  loading={creating}
                  disabled={!repo?.trim() || prompt.trim() === ""}
                  onClick={() => void create()}
                >
                  {t("admin.rn.create")}
                </Button>
              </Flex>
            </Flex>
          )}
        </Flex>
      </Drawer>
      {(current.data || !current.error) && (
        <SurfaceCard noPadding>
          {scheduleView ? (
            <RecordTable<RunnerSchedule>
              size="small"
              loading={schedules.data === undefined}
              dataSource={schedules.data ?? []}
              pagination={false}
              locale={{ emptyText: t("admin.rn.cronEmpty") }}
              columns={[
                { title: t("admin.rn.repoCol"), width: 180, render: (_, row) => row.repo },
                { title: "cron", width: 130, render: (_, row) => row.cron },
                {
                  title: t("admin.rn.next"),
                  width: 170,
                  render: (_, row) =>
                    row.nextRunAt === null ? "—" : new Date(row.nextRunAt).toLocaleString(),
                },
                {
                  title: t("admin.rv.col.status"),
                  width: 90,
                  render: (_, row) =>
                    row.enabled ? (
                      <Tag color="green">{t("admin.rn.on")}</Tag>
                    ) : (
                      <Tag>{t("admin.rn.paused")}</Tag>
                    ),
                },
                {
                  title: t("admin.rv.col.actions"),
                  width: 170,
                  fixed: "end",
                  render: (_, row) => (
                    <Flex gap={8} wrap="wrap">
                      <Button
                        size="small"
                        onClick={() =>
                          void updateSchedule(
                            row,
                            row.enabled ? api.pauseRunnerSchedule : api.resumeRunnerSchedule,
                          )
                        }
                      >
                        {row.enabled ? t("admin.rn.pause") : t("admin.rn.resume")}
                      </Button>
                      <Popconfirm
                        title={t("admin.rn.cronDel")}
                        onConfirm={() => updateSchedule(row, api.removeRunnerSchedule)}
                      >
                        <Button size="small" danger>
                          {t("admin.rn.delete")}
                        </Button>
                      </Popconfirm>
                    </Flex>
                  ),
                },
              ]}
            />
          ) : (
            <RecordTable<RunnerTask>
              loading={tasks.data === undefined}
              dataSource={tasks.data ?? []}
              pagination={{ pageSize: 20, hideOnSinglePage: true }}
              locale={{ emptyText: t("admin.rn.empty") }}
              columns={[
                {
                  title: t("admin.rn.repoCol"),
                  width: 200,
                  render: (_, task) => (
                    <Flex vertical gap={2} align="start">
                      <Button
                        type="link"
                        size="small"
                        style={{
                          padding: 0,
                          height: "auto",
                          maxWidth: 200,
                          whiteSpace: "normal",
                          overflowWrap: "anywhere",
                          textAlign: "start",
                        }}
                        title={t("admin.rn.details")}
                        onClick={() => setDetailId(task.id)}
                      >
                        {task.repo}
                      </Button>
                      <Typography.Text type="secondary">{task.creatorLogin}</Typography.Text>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {when(task.createdAt)}
                      </Typography.Text>
                      {(task.error || task.submission?.error) && (
                        <Typography.Text
                          type="danger"
                          style={{ maxWidth: 200, whiteSpace: "normal", overflowWrap: "anywhere" }}
                        >
                          {task.error || task.submission?.error}
                        </Typography.Text>
                      )}
                      {task.ticketRef !== undefined && task.ticketRef !== "" && (
                        <Tag color="blue">{task.ticketRef}</Tag>
                      )}
                      {task.fixOf !== undefined && task.fixOf !== "" && (
                        <Tag color="gold">{t("admin.rn.ci.autoFix")}</Tag>
                      )}
                    </Flex>
                  ),
                },
                {
                  title: t("admin.rn.execution"),
                  width: 100,
                  render: (_, task) => (
                    <Tag color={STATUS[task.status].color}>{t(STATUS[task.status].text)}</Tag>
                  ),
                },
                {
                  title: t("admin.rn.verification"),
                  width: 110,
                  render: (_, task) => {
                    const status = task.verification && VERIFICATION[task.verification];
                    if (!status) return task.status === "done" ? t("admin.rn.noReport") : "—";
                    return <Tag color={status.color}>{t(status.text)}</Tag>;
                  },
                },
                {
                  title: t("admin.rn.submission"),
                  width: 145,
                  render: (_, task) => {
                    const submission = task.submission;
                    if (!submission) {
                      if (!task.submit || task.status !== "done") return "—";
                      if (
                        task.verification === "failed" ||
                        task.verification === "blocked" ||
                        task.verification === "unknown"
                      ) {
                        return <Tag color="red">{t("admin.rn.unavailable")}</Tag>;
                      }
                      return <Tag color="processing">{t("admin.rn.waiting")}</Tag>;
                    }
                    const status = SUBMISSION[submission.status];
                    const link =
                      submission.url && /^https?:\/\//i.test(submission.url)
                        ? submission.url
                        : undefined;
                    const tag =
                      submission.status === "opened" && !link ? (
                        <Tag color="gold">{t("admin.rn.openedNoUrl")}</Tag>
                      ) : (
                        <Tag color={status?.color}>
                          {status ? t(status.text) : submission.status}
                        </Tag>
                      );
                    return (
                      <Flex vertical gap={4} align="start">
                        {link ? (
                          <a href={link} target="_blank" rel="noreferrer">
                            {tag}
                          </a>
                        ) : (
                          tag
                        )}
                        {submission.commit && (
                          <Typography.Text code title={submission.commit}>
                            {submission.commit.slice(0, 12)}
                          </Typography.Text>
                        )}
                      </Flex>
                    );
                  },
                },
                {
                  title: t("admin.rn.ci"),
                  width: 125,
                  render: (_, task) => {
                    const submission = task.submission;
                    if (submission?.status !== "opened" || !submission.url) return "—";
                    const ci = submission.ciState && CI_STATE[submission.ciState];
                    return ci ? (
                      <Tag color={ci.color} title={submission.ciDetail || undefined}>
                        {t(ci.text)}
                      </Tag>
                    ) : (
                      <Tag>{t("admin.rn.noReport")}</Tag>
                    );
                  },
                },
                {
                  title: t("admin.rn.assignee"),
                  width: 110,
                  render: (_, task) => task.assignee ?? "—",
                },
                {
                  title: t("admin.rv.col.actions"),
                  width: 176,
                  fixed: "end",
                  render: (_, task) => (
                    <Flex gap={8} wrap="wrap">
                      {(canListProjects || canListMembers) && (
                        <Button
                          size="small"
                          onClick={() => {
                            const owner = projects
                              .find((candidate) => candidate.key === task.repo)
                              ?.members.find((member) => member.login === task.assignee);
                            const admin = members.find((member) => member.login === task.assignee);
                            setAssignChoice(owner?.userId ?? admin?.id ?? task.assignee);
                            setAssigning(task);
                          }}
                        >
                          {t("admin.rn.assign")}
                        </Button>
                      )}
                      {task.status === "done" && (
                        <Button size="small" onClick={() => void showResult(task.id)}>
                          {t("admin.rn.result")}
                        </Button>
                      )}
                      {running(task) && (
                        <Popconfirm
                          title={t("admin.rn.cancelAsk")}
                          onConfirm={() => void cancel(task.id)}
                        >
                          <Button size="small" danger>
                            {t("admin.rn.cancel")}
                          </Button>
                        </Popconfirm>
                      )}
                    </Flex>
                  ),
                },
              ]}
            />
          )}
        </SurfaceCard>
      )}
      <Drawer
        title={t("admin.rn.details")}
        size="min(460px, 100vw)"
        open={detail !== undefined}
        onClose={() => setDetailId(undefined)}
      >
        {detail && (
          <Descriptions column={1} size="small">
            <Descriptions.Item label={t("admin.rn.repoCol")}>{detail.repo}</Descriptions.Item>
            <Descriptions.Item label={t("admin.rn.assignee")}>
              {detail.assignee ?? "—"}
            </Descriptions.Item>
            <Descriptions.Item label={t("admin.rv.col.created")}>
              {when(detail.createdAt)}
            </Descriptions.Item>
            <Descriptions.Item label={t("admin.rv.col.finished")}>
              {when(detail.finishedAt)}
            </Descriptions.Item>
            <Descriptions.Item label={t("admin.rn.changed")}>{detail.changed}</Descriptions.Item>
            <Descriptions.Item label={t("admin.rn.tokens")}>
              {detail.inputTokens + detail.outputTokens}
            </Descriptions.Item>
            {detail.submission?.commit && (
              <Descriptions.Item label={t("admin.rv.col.commit")}>
                <Typography.Text code copyable>
                  {detail.submission.commit}
                </Typography.Text>
              </Descriptions.Item>
            )}
            {detail.submission?.ciDetail && (
              <Descriptions.Item label={t("admin.rn.ci")}>
                {detail.submission.ciDetail}
              </Descriptions.Item>
            )}
            {(detail.error || detail.submission?.error) && (
              <Descriptions.Item label={t("admin.rv.col.error")}>
                <Typography.Text type="danger">
                  {detail.error || detail.submission?.error}
                </Typography.Text>
              </Descriptions.Item>
            )}
          </Descriptions>
        )}
      </Drawer>
      <Modal
        open={assigning !== undefined}
        title={t("admin.rn.assignTitle", { id: assigning?.id.slice(0, 8) ?? "" })}
        okText={t("admin.rn.ok")}
        cancelText={t("admin.rn.cancel")}
        onOk={() => void saveAssignment()}
        onCancel={() => setAssigning(undefined)}
      >
        <Flex vertical gap={8}>
          <ReadError read={projectRead} />
          <ReadError read={memberRead} />
          <Select
            style={{ width: "100%" }}
            aria-label={t("admin.rn.assignTo")}
            placeholder={t("admin.rn.none")}
            allowClear
            value={assignChoice}
            onChange={(value) => setAssignChoice(value)}
            options={assigningOptions}
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {t("admin.rn.assignNote")}
          </Typography.Text>
        </Flex>
      </Modal>
      <Modal
        open={answer !== undefined}
        title={t("admin.rn.resultTitle")}
        footer={null}
        width={720}
        onCancel={() => setAnswer(undefined)}
      >
        <Typography.Paragraph style={{ whiteSpace: "pre-wrap" }}>
          {answer?.text}
        </Typography.Paragraph>
      </Modal>
    </Flex>
  );
}
