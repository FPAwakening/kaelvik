import type { MessageKey } from "@kaelvik/i18n";
import type { ReviewJob } from "@kaelvik/protocol";
import { App, Button, Flex, Popconfirm, Tag, Typography } from "antd";
import { api } from "./api.js";
import { locale, t } from "./i18n.js";
import { ReadError, useRead } from "./read.js";
import { PageHeader, RecordTable, SurfaceCard } from "./ui.js";

const when = (ms: number | undefined) =>
  ms === undefined ? "—" : new Date(ms).toLocaleString(locale);
const short = (commit: string | undefined) => (commit === undefined ? "—" : commit.slice(0, 12));

const STATUS: Record<ReviewJob["status"], { color: string; text: MessageKey }> = {
  pending: { color: "gold", text: "admin.rv.pending" },
  running: { color: "processing", text: "admin.rv.running" },
  completed: { color: "green", text: "admin.rv.done" },
  failed: { color: "red", text: "admin.rv.failed" },
};

const reviewDelay = (rows: ReviewJob[]) =>
  rows.some((row) => row.status === "pending" || row.status === "running") ? 3000 : undefined;

export function Reviews() {
  const { message } = App.useApp();
  const reviews = useRead(api.reviewJobs, reviewDelay);
  const rows = reviews.data;

  const retry = async (id: string) => {
    try {
      await api.retryReviewJob(id);
      message.success(t("admin.rv.retried"));
    } catch (error) {
      message.error((error as Error).message);
    }
    reviews.refresh();
  };

  return (
    <Flex vertical gap={20}>
      <PageHeader icon="reviews" title={t("admin.rv.title")} subtitle={t("admin.rv.note")} />
      <ReadError read={reviews} />
      {(rows || !reviews.error) && (
        <SurfaceCard noPadding>
          <RecordTable<ReviewJob>
            loading={rows === undefined}
            dataSource={rows ?? []}
            pagination={{ pageSize: 20, hideOnSinglePage: true }}
            locale={{ emptyText: t("admin.rv.empty") }}
            columns={[
              {
                title: t("admin.rv.col.review"),
                render: (_, job) => (
                  <Flex vertical gap={2}>
                    <Typography.Link href={job.url} target="_blank" rel="noreferrer">
                      {job.title}
                    </Typography.Link>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {job.repo} · {job.branch}
                    </Typography.Text>
                  </Flex>
                ),
              },
              {
                title: t("admin.rv.col.commit"),
                width: 130,
                render: (_, job) => (
                  <Typography.Text code style={{ fontFamily: "var(--adm-mono)", fontSize: 12 }}>
                    {short(job.reviewedCommit ?? job.commit)}
                  </Typography.Text>
                ),
              },
              { title: t("admin.rv.col.by"), width: 120, render: (_, row) => row.requester },
              {
                title: t("admin.rv.col.status"),
                width: 110,
                render: (_, job) => (
                  <Tag color={STATUS[job.status].color}>{t(STATUS[job.status].text)}</Tag>
                ),
              },
              {
                title: t("admin.rv.col.model"),
                width: 150,
                render: (_, job) =>
                  job.model === undefined
                    ? "—"
                    : `${job.model} · ${job.inputTokens + job.outputTokens}`,
              },
              {
                title: t("admin.rv.col.error"),
                width: 240,
                render: (_, job) =>
                  job.error === undefined ? null : (
                    <Typography.Text type="danger" ellipsis={{ tooltip: job.error }}>
                      {job.error}
                    </Typography.Text>
                  ),
              },
              {
                title: t("admin.rv.col.created"),
                width: 180,
                render: (_, job) => when(job.createdAt),
              },
              {
                title: t("admin.rv.col.finished"),
                width: 180,
                render: (_, job) => when(job.finishedAt),
              },
              {
                title: t("admin.rv.col.actions"),
                width: 100,
                align: "right",
                fixed: "end",
                render: (_, job) =>
                  job.status === "failed" ? (
                    <Popconfirm title={t("admin.rv.again")} onConfirm={() => void retry(job.id)}>
                      <Button size="small">{t("admin.rv.retry")}</Button>
                    </Popconfirm>
                  ) : null,
              },
            ]}
          />
        </SurfaceCard>
      )}
    </Flex>
  );
}
