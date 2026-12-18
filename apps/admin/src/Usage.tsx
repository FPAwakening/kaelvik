import type {
  AdoptionStats,
  ModelCost,
  ModelUsage,
  ProjectUsage,
  UsageDay,
} from "@kaelvik/protocol";
import { Col, Flex, Row, Segmented, Table, Tooltip, Typography } from "antd";
import { useEffect, useState } from "react";
import { api } from "./api.js";
import { locale, t } from "./i18n.js";
import { KpiCard, PageHeader, SurfaceCard } from "./ui.js";

const count = (value: number) => value.toLocaleString(locale);

function TrendBar({ day, peak }: { day: UsageDay; peak: number }) {
  const tokens = day.inputTokens + day.outputTokens;
  return (
    <Tooltip
      title={t("admin.usage.day.tip", {
        day: day.day,
        requests: day.requests,
        tokens: count(tokens),
      })}
    >
      <Flex
        vertical
        justify="flex-end"
        style={{ flex: 1, height: 104, minWidth: 6, cursor: "default" }}
      >
        <div
          style={{
            height: Math.max(3, Math.round((tokens / peak) * 104)),
            background: "var(--adm-primary)",
            borderRadius: "4px 4px 1px 1px",
            opacity: day.requests === 0 ? 0.16 : 1,
          }}
        />
      </Flex>
    </Tooltip>
  );
}

function CountBar({ day, peak }: { day: { day: string; count: number }; peak: number }) {
  return (
    <Tooltip title={t("admin.usage.blocked.day.tip", { day: day.day, count: day.count })}>
      <Flex
        vertical
        justify="flex-end"
        style={{ flex: 1, height: 104, minWidth: 6, cursor: "default" }}
      >
        <div
          style={{
            height: Math.max(3, Math.round((day.count / peak) * 104)),
            background: "var(--adm-danger)",
            borderRadius: "4px 4px 1px 1px",
            opacity: day.count === 0 ? 0.16 : 1,
          }}
        />
      </Flex>
    </Tooltip>
  );
}

export function Usage() {
  const [days, setDays] = useState(1);
  const [rows, setRows] = useState<ModelUsage[]>();
  const [costs, setCosts] = useState<ModelCost[]>();
  const [projects, setProjects] = useState<ProjectUsage[]>();
  const [trend, setTrend] = useState<UsageDay[]>();
  const [adoption, setAdoption] = useState<AdoptionStats>();

  useEffect(() => {
    setRows(undefined);
    setCosts(undefined);
    setProjects(undefined);
    setTrend(undefined);
    setAdoption(undefined);
    void api.usage(days).then(setRows);
    void api.modelCosts(days).then(setCosts);
    void api.projectUsage(days).then(setProjects);
    void api.usageTrend(days).then(setTrend);
    void api.adoption(days).then(setAdoption);
  }, [days]);

  const spent = (costs ?? []).reduce((sum, row) => sum + row.cost, 0);
  const total = (rows ?? []).reduce((sum, row) => sum + row.inputTokens + row.outputTokens, 0);
  const peak = Math.max(1, ...(trend ?? []).map((day) => day.inputTokens + day.outputTokens));

  const subs = (status: string) =>
    adoption?.submissions.find((row) => row.status === status)?.count ?? 0;
  const subTotal = (adoption?.submissions ?? []).reduce((sum, row) => sum + row.count, 0);
  const subTurned = subs("denied") + subs("expired") + subs("failed");
  const blockedPeak = Math.max(1, ...(adoption?.blockedByDay ?? []).map((day) => day.count));

  return (
    <Flex vertical gap={20}>
      <PageHeader
        icon="usage"
        title={t("admin.usage.title")}
        subtitle={t("admin.usage.note", { total: count(total) })}
        actions={
          <Segmented
            value={days}
            onChange={setDays}
            options={[
              { value: 1, label: t("admin.usage.day1") },
              { value: 7, label: t("admin.usage.day7") },
              { value: 30, label: t("admin.usage.day30") },
            ]}
          />
        }
      />

      {adoption !== undefined && (
        <>
          <div className="adm-kpi-grid" style={{ marginBottom: 0 }}>
            <KpiCard
              label={t("admin.usage.adopt.rate")}
              value={adoption.activeUsers}
              sub={t("admin.usage.adopt.rateSub", {
                total: adoption.members,
                pct:
                  adoption.members > 0
                    ? Math.round((adoption.activeUsers / adoption.members) * 100)
                    : 0,
              })}
              icon="members"
            />
            <KpiCard
              label={t("admin.usage.blocked")}
              value={adoption.blocked}
              danger={adoption.blocked > 0}
              icon="shield"
            />
            <KpiCard
              label={t("admin.usage.subOpened")}
              value={subs("opened")}
              sub={t("admin.usage.subOpenedSub", { total: subTotal })}
              icon="reviews"
            />
            <KpiCard
              label={t("admin.usage.subTurned")}
              value={subTurned}
              sub={t("admin.usage.subTurnedSub", {
                denied: subs("denied"),
                expired: subs("expired"),
                failed: subs("failed"),
              })}
              icon="alert"
            />
          </div>

          <Row gutter={[16, 16]}>
            <Col xs={24} lg={12}>
              <SurfaceCard title={t("admin.usage.trend")}>
                <Flex gap={3} align="flex-end" style={{ minHeight: 104 }}>
                  {(trend ?? []).length === 0 ? (
                    <Typography.Text type="secondary">{t("admin.usage.empty")}</Typography.Text>
                  ) : (
                    (trend ?? []).map((day) => <TrendBar key={day.day} day={day} peak={peak} />)
                  )}
                </Flex>
              </SurfaceCard>
            </Col>
            <Col xs={24} lg={12}>
              <SurfaceCard title={t("admin.usage.blockedTitle")}>
                <Flex gap={3} align="flex-end" style={{ minHeight: 104 }}>
                  {(adoption.blockedByDay ?? []).length === 0 ? (
                    <Typography.Text type="secondary">
                      {t("admin.usage.blockedEmpty")}
                    </Typography.Text>
                  ) : (
                    (adoption.blockedByDay ?? []).map((day) => (
                      <CountBar key={day.day} day={day} peak={blockedPeak} />
                    ))
                  )}
                </Flex>
              </SurfaceCard>
            </Col>
          </Row>

          {adoption.blockedByTool.length > 0 && (
            <SurfaceCard title={t("admin.usage.blockedTitle")} noPadding>
              <Table<{ tool: string; count: number }>
                scroll={{ x: "max-content" }}
                rowKey="tool"
                size="small"
                dataSource={adoption.blockedByTool}
                pagination={false}
                columns={[
                  { title: t("admin.usage.tool"), dataIndex: "tool" },
                  {
                    title: t("admin.usage.times"),
                    width: 110,
                    align: "right",
                    render: (_, row) => count(row.count),
                  },
                ]}
              />
            </SurfaceCard>
          )}
        </>
      )}

      <SurfaceCard
        title={t("admin.usage.byModel")}
        extra={
          <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
            {spent > 0
              ? t("admin.usage.spent", { spent: spent.toFixed(2) })
              : t("admin.usage.noPrices")}
          </Typography.Text>
        }
        noPadding
      >
        <Table<ModelCost>
          scroll={{ x: "max-content" }}
          rowKey="model"
          loading={costs === undefined}
          dataSource={costs ?? []}
          pagination={false}
          locale={{ emptyText: t("admin.usage.empty") }}
          columns={[
            { title: t("admin.usage.model"), dataIndex: "model" },
            {
              title: t("admin.usage.requests"),
              width: 110,
              align: "right",
              render: (_, row) => count(row.requests),
            },
            {
              title: t("admin.usage.input"),
              width: 150,
              align: "right",
              render: (_, row) => count(row.inputTokens),
            },
            {
              title: t("admin.usage.cacheRate"),
              width: 120,
              align: "right",
              render: (_, row) =>
                row.inputTokens > 0
                  ? `${Math.round((row.cachedTokens / row.inputTokens) * 100)}%`
                  : "—",
            },
            {
              title: t("admin.usage.output"),
              width: 150,
              align: "right",
              render: (_, row) => count(row.outputTokens),
            },
            {
              title: t("admin.usage.cost"),
              width: 120,
              align: "right",
              render: (_, row) => (row.cost > 0 ? row.cost.toFixed(2) : "—"),
            },
          ]}
        />
      </SurfaceCard>

      <SurfaceCard title={t("admin.usage.byProject")} noPadding>
        <Table<ProjectUsage>
          scroll={{ x: "max-content" }}
          rowKey="project"
          loading={projects === undefined}
          dataSource={projects ?? []}
          pagination={false}
          locale={{ emptyText: t("admin.usage.empty") }}
          columns={[
            {
              title: t("admin.usage.project"),
              dataIndex: "project",
              render: (value: string) => value || t("admin.usage.unassigned"),
            },
            {
              title: t("admin.usage.members"),
              width: 100,
              align: "right",
              render: (_, row) => count(row.members),
            },
            {
              title: t("admin.usage.requests"),
              width: 110,
              align: "right",
              render: (_, row) => count(row.requests),
            },
            {
              title: t("admin.usage.input"),
              width: 150,
              align: "right",
              render: (_, row) => count(row.inputTokens),
            },
            {
              title: t("admin.usage.output"),
              width: 150,
              align: "right",
              render: (_, row) => count(row.outputTokens),
            },
            {
              title: t("admin.usage.cost"),
              width: 120,
              align: "right",
              render: (_, row) => (row.cost > 0 ? row.cost.toFixed(2) : "—"),
            },
          ]}
        />
      </SurfaceCard>

      <SurfaceCard title={t("admin.usage.byMember")} noPadding>
        <Table<ModelUsage>
          scroll={{ x: "max-content" }}
          rowKey="login"
          loading={rows === undefined}
          dataSource={rows ?? []}
          pagination={false}
          locale={{ emptyText: t("admin.usage.empty") }}
          columns={[
            { title: t("admin.usage.account"), dataIndex: "login" },
            {
              title: t("admin.usage.requests"),
              width: 110,
              align: "right",
              render: (_, row) => count(row.requests),
            },
            {
              title: t("admin.usage.failed"),
              width: 90,
              align: "right",
              render: (_, row) =>
                row.failed === 0 ? (
                  "0"
                ) : (
                  <Typography.Text type="danger">{count(row.failed)}</Typography.Text>
                ),
            },
            {
              title: t("admin.usage.input"),
              width: 150,
              align: "right",
              render: (_, row) => count(row.inputTokens),
            },
            {
              title: t("admin.usage.cached"),
              width: 150,
              align: "right",
              render: (_, row) => count(row.cachedTokens),
            },
            {
              title: t("admin.usage.output"),
              width: 150,
              align: "right",
              render: (_, row) => count(row.outputTokens),
            },
            {
              title: t("admin.usage.last"),
              width: 190,
              render: (_, row) => new Date(row.lastAt).toLocaleString(locale),
            },
          ]}
        />
      </SurfaceCard>
    </Flex>
  );
}
