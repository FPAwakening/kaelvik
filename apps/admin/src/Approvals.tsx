import type { MessageKey } from "@kaelvik/i18n";
import type { OrgApproval, SessionUser } from "@kaelvik/protocol";
import { App, Button, Flex, Popconfirm, Tag, Typography } from "antd";
import { useEffect, useMemo, useState } from "react";
import { ApiFailure, api } from "./api.js";
import { locale, t } from "./i18n.js";
import { ReadError, useRead } from "./read.js";
import { PageHeader, RecordTable, SurfaceCard } from "./ui.js";

const REFUSALS: Record<string, MessageKey> = {
  no_such_approval: "admin.ap.noSuch",
  already_decided: "admin.ap.decided",
  own_request: "admin.ap.own",
  not_a_member: "admin.ap.notMember",
  approval_needs_admin: "admin.ap.needsAdmin",
  not_assignee: "admin.ap.notAssignee",
  assignee_not_maintainer: "admin.ap.notMaintainer",
  direct_decision: "admin.ap.direct",
};

const when = (ms: number | undefined) =>
  ms === undefined ? "—" : new Date(ms).toLocaleString(locale);

const STATUS: Record<OrgApproval["status"], { color: string; text: MessageKey }> = {
  pending: { color: "gold", text: "admin.ap.pending" },
  approved: { color: "green", text: "admin.ap.approved" },
  denied: { color: "red", text: "admin.ap.denied" },
  used: { color: "default", text: "admin.ap.used" },
  expired: { color: "default", text: "admin.ap.expired" },
};

export function Approvals({
  me,
  onPendingChange,
}: {
  me: SessionUser;
  onPendingChange: (count: number) => void;
}) {
  const { message } = App.useApp();
  const approvals = useRead(api.approvals);
  const [focus] = useState(() => new URLSearchParams(window.location.search).get("focus") ?? "");
  const rows = useMemo(() => {
    const priority = (row: OrgApproval) =>
      row.id === focus ? 0 : row.status === "pending" ? 1 : 2;
    return approvals.data?.toSorted((a, b) => priority(a) - priority(b));
  }, [approvals.data, focus]);

  useEffect(() => {
    if (rows) onPendingChange(rows.filter((row) => row.status === "pending").length);
  }, [rows, onPendingChange]);

  useEffect(() => {
    if (focus !== "" && rows !== undefined) {
      document.getElementById(`approval-${focus}`)?.scrollIntoView({ block: "center" });
    }
  }, [focus, rows]);

  const decide = async (id: string, decision: "approved" | "denied") => {
    try {
      await api.decideApproval(id, decision);
      message.success(t(decision === "approved" ? "admin.ap.approved" : "admin.ap.denied"));
    } catch (error) {
      const refusal = error instanceof ApiFailure ? REFUSALS[error.code] : undefined;
      message.error(refusal === undefined ? (error as Error).message : t(refusal));
    }
    approvals.refresh();
  };

  return (
    <Flex vertical gap={20}>
      <PageHeader icon="approvals" title={t("admin.ap.title")} subtitle={t("admin.ap.note")} />
      <style>{".approval-focus td { background: var(--adm-primary-soft) !important; }"}</style>
      <ReadError read={approvals} />
      {(rows || !approvals.error) && (
        <SurfaceCard noPadding>
          <RecordTable<OrgApproval>
            rowClassName={(approval) => (approval.id === focus ? "approval-focus" : "")}
            onRow={(approval) => ({ id: `approval-${approval.id}` })}
            loading={rows === undefined}
            dataSource={rows ?? []}
            pagination={{ pageSize: 20, hideOnSinglePage: true }}
            locale={{ emptyText: t("admin.ap.empty") }}
            columns={[
              {
                title: t("admin.ap.col.request"),
                render: (_, approval) => (
                  <Flex align="center" gap={8} wrap="wrap">
                    <Typography.Text strong>{approval.summary}</Typography.Text>
                    <Tag>{approval.kind}</Tag>
                  </Flex>
                ),
              },
              { title: t("admin.ap.col.by"), width: 130, render: (_, row) => row.requester },
              {
                title: t("admin.ap.col.assignee"),
                width: 120,
                render: (_, approval) => approval.assignee ?? "—",
              },
              { title: t("admin.ap.col.created"), width: 185, render: (_, a) => when(a.createdAt) },
              { title: t("admin.ap.col.expires"), width: 185, render: (_, a) => when(a.expiresAt) },
              {
                title: t("admin.rv.col.status"),
                width: 165,
                render: (_, approval) => {
                  const tag = STATUS[approval.status];
                  return (
                    <Flex align="center" gap={6} wrap="wrap">
                      <Tag color={tag.color}>{t(tag.text)}</Tag>
                      {approval.suggestedBy !== undefined && (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          {t("admin.ap.suggested", { by: approval.suggestedBy })}
                        </Typography.Text>
                      )}
                      {approval.decidedBy !== undefined && (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          {approval.decidedBy}
                        </Typography.Text>
                      )}
                    </Flex>
                  );
                },
              },
              {
                title: t("admin.rv.col.actions"),
                width: 165,
                align: "right",
                fixed: "end",
                render: (_, approval) =>
                  approval.status === "pending" && approval.requester !== me.login ? (
                    <Flex gap={8} justify="flex-end" wrap="wrap">
                      <Popconfirm
                        title={t("admin.ap.approveAsk", { summary: approval.summary })}
                        description={t("admin.ap.approveSub", { by: approval.requester })}
                        onConfirm={() => void decide(approval.id, "approved")}
                      >
                        <Button size="small" type="primary">
                          {t("admin.ap.approve")}
                        </Button>
                      </Popconfirm>
                      <Popconfirm
                        title={t("admin.ap.denyAsk", { summary: approval.summary })}
                        onConfirm={() => void decide(approval.id, "denied")}
                      >
                        <Button size="small" danger>
                          {t("admin.ap.deny")}
                        </Button>
                      </Popconfirm>
                    </Flex>
                  ) : approval.status === "pending" && approval.requester === me.login ? (
                    <Typography.Text type="secondary" title={t("admin.ap.own")}>
                      {t("admin.ap.ownTag")}
                    </Typography.Text>
                  ) : null,
              },
            ]}
          />
        </SurfaceCard>
      )}
    </Flex>
  );
}
