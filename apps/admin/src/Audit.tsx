import type { MessageKey } from "@kaelvik/i18n";
import type { AuditRecord, AuditSummary } from "@kaelvik/protocol";
import {
  Alert,
  Button,
  Card,
  DatePicker,
  Drawer,
  Flex,
  Input,
  Select,
  Table,
  Tag,
  Timeline,
  Tooltip,
  Typography,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import { type AuditFilters, api } from "./api.js";
import { locale, t } from "./i18n.js";
import { PageHeader, SurfaceCard } from "./ui.js";

/** How each kind of decision is shown. Anything not listed is shown as recorded. */
const DECISIONS: Record<string, { label: MessageKey; color?: string }> = {
  allowed: { label: "admin.au.d.allowed", color: "green" },
  approved: { label: "admin.au.d.approved", color: "green" },
  asked: { label: "admin.au.d.asked", color: "gold" },
  refused: { label: "admin.au.d.refused", color: "orange" },
  denied: { label: "admin.au.d.denied", color: "red" },
  violation: { label: "admin.au.d.violation", color: "red" },
  rejected: { label: "admin.au.d.rejected", color: "red" },
  loaded: { label: "admin.au.d.loaded", color: "blue" },
  published: { label: "admin.au.d.published", color: "blue" },
  invited: { label: "admin.au.d.invited", color: "blue" },
  uninvited: { label: "admin.au.d.uninvited" },
  disabled: { label: "admin.au.d.disabled", color: "orange" },
  active: { label: "admin.au.d.active" },
  role: { label: "admin.au.d.role", color: "blue" },
  saved: { label: "admin.au.d.saved", color: "blue" },
  removed: { label: "admin.au.d.removed", color: "orange" },
  exported: { label: "admin.au.d.exported", color: "purple" },
  viewed: { label: "admin.au.d.viewed", color: "purple" },
  pruned: { label: "admin.au.d.pruned", color: "orange" },
  edited: { label: "admin.au.d.edited", color: "gold" },
  passed: { label: "admin.au.d.passed", color: "green" },
  failed: { label: "admin.au.d.failed", color: "orange" },
  timeout: { label: "admin.au.d.timeout", color: "orange" },
  blocked: { label: "admin.au.d.blocked", color: "red" },
  created: { label: "admin.au.d.created", color: "blue" },
  signed_in: { label: "admin.au.d.signed_in", color: "green" },
  signed_out: { label: "admin.au.d.signed_out", color: "orange" },
  password_changed: { label: "admin.au.d.password_changed", color: "blue" },
  password_reset: { label: "admin.au.d.password_reset", color: "gold" },
};

/** What was acted on or with. Anything not listed is shown as recorded. */
const TOOLS: Record<string, MessageKey> = {
  file_read: "admin.au.t.file_read",
  file_list: "admin.au.t.file_list",
  file_search: "admin.au.t.file_search",
  file_find: "admin.au.t.file_find",
  shell_output: "admin.au.t.shell_output",
  shell_stop: "admin.au.t.shell_stop",
  explore: "admin.au.t.explore",
  web_fetch: "admin.au.t.web_fetch",
  symbol_search: "admin.au.t.symbol_search",
  repo_outline: "admin.au.t.repo_outline",
  codebase_search: "admin.au.t.codebase_search",
  tool_search: "admin.au.t.tool_search",
  go_to_definition: "admin.au.t.go_to_definition",
  find_references: "admin.au.t.find_references",
  hover: "admin.au.t.hover",
  workspace_symbols: "admin.au.t.workspace_symbols",
  diagnostics: "admin.au.t.diagnostics",
  rename_symbol: "admin.au.t.rename_symbol",
  code_action: "admin.au.t.code_action",
  lsp: "admin.au.t.lsp",
  file_edit: "admin.au.t.file_edit",
  file_delete: "admin.au.t.file_delete",
  file_write: "admin.au.t.file_write",
  shell_run: "admin.au.t.shell_run",
  shell_exec: "admin.au.t.shell_exec",
  shell_type: "admin.au.t.shell_type",
  ask_question: "admin.au.t.ask_question",
  approval: "admin.au.t.approval",
  policy: "admin.au.t.policy",
  member: "admin.au.t.member",
  model: "admin.au.t.model",
  project: "admin.au.t.project",
  audit: "admin.au.t.audit",
  replay: "admin.au.t.replay",
  verify: "admin.au.t.verify",
  kb_search: "admin.au.t.kb_search",
  ticket: "admin.au.t.ticket",
};
const ROLE_NAMES: Record<string, MessageKey> = {
  admin: "admin.me.admin",
  member: "admin.me.member",
};

type Verdict = { ok: boolean; count: number; brokenAt?: number; since?: number };

/** What desktops and administrators did, newest first, with a check that the record is intact. */
export function Audit() {
  const [records, setRecords] = useState<AuditRecord[]>([]);
  const [next, setNext] = useState<number>();
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState<AuditFilters>({});
  const [summary, setSummary] = useState<AuditSummary>();
  const [timeline, setTimeline] = useState<{ record: AuditRecord; events: AuditRecord[] }>();
  const change = (patch: AuditFilters) => setFilters((held) => ({ ...held, ...patch }));
  const openTimeline = async (record: AuditRecord) => {
    setTimeline({ record, events: [] });
    const page = await api.auditTimeline(record.device, record.log);
    setTimeline({ record, events: page.events });
  };
  const [verdict, setVerdict] = useState<Verdict>();
  const [verifying, setVerifying] = useState(false);

  const load = useCallback(
    async (before?: number) => {
      setLoading(true);
      try {
        const page = await api.audit({
          ...filters,
          ...(before === undefined ? {} : { before }),
        });
        setRecords((held) => (before === undefined ? page.events : [...held, ...page.events]));
        setNext(page.next);
      } finally {
        setLoading(false);
      }
    },
    [filters],
  );
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    api
      .auditSummary(filters)
      .then(setSummary)
      .catch(() => setSummary(undefined));
  }, [filters]);

  const verify = async () => {
    setVerifying(true);
    try {
      setVerdict(await api.verifyAudit());
    } finally {
      setVerifying(false);
    }
  };

  return (
    <Flex vertical gap={20}>
      <PageHeader
        icon="audit"
        title={t("admin.au.title")}
        actions={
          <>
            <Button type="primary" loading={verifying} onClick={verify}>
              {t("admin.au.verify")}
            </Button>
          </>
        }
      />

      <SurfaceCard>
        <Flex gap={8} wrap="wrap" align="center">
          <Input.Search
            allowClear
            placeholder={t("admin.au.f.actor")}
            style={{ width: 165 }}
            onSearch={(value) => change({ actor: value.trim() })}
          />
          <Input.Search
            allowClear
            placeholder={t("admin.au.f.project")}
            style={{ width: 165 }}
            onSearch={(value) => change({ project: value.trim() })}
          />
          <Input.Search
            allowClear
            placeholder={t("admin.au.f.text")}
            style={{ width: 190 }}
            onSearch={(value) => change({ text: value.trim() })}
          />
          <Select
            allowClear
            placeholder={t("admin.au.f.tool")}
            style={{ width: 140 }}
            value={filters.tool}
            onChange={(tool?: string) => change({ tool })}
            options={Object.entries(TOOLS).map(([value, label]) => ({ value, label: t(label) }))}
          />
          <Select
            allowClear
            placeholder={t("admin.au.f.decision")}
            style={{ width: 135 }}
            value={filters.decision}
            onChange={(decision?: string) => change({ decision })}
            options={Object.entries(DECISIONS).map(([value, { label }]) => ({
              value,
              label: t(label),
            }))}
          />
          <DatePicker.RangePicker
            showTime
            placeholder={[t("admin.au.f.since"), t("admin.au.f.until")]}
            onChange={(range) =>
              change({
                since: range?.[0]?.valueOf(),
                until: range?.[1]?.valueOf(),
              })
            }
          />
        </Flex>
      </SurfaceCard>

      {verdict !== undefined &&
        (verdict.ok ? (
          <Alert
            type="success"
            showIcon
            closable
            onClose={() => setVerdict(undefined)}
            message={
              verdict.since !== undefined
                ? t("admin.au.okSince", { count: verdict.count, since: verdict.since })
                : t("admin.au.ok", { count: verdict.count })
            }
          />
        ) : (
          <Alert
            type="error"
            showIcon
            message={t("admin.au.broken", { n: verdict.brokenAt ?? 0 })}
          />
        ))}

      {summary !== undefined && (
        <Card size="small" title={t("admin.audit.summary")}>
          <Flex gap={32} wrap align="stretch">
            <div>
              <Typography.Text type="secondary">{t("admin.audit.matched")}</Typography.Text>
              <Typography.Title level={4} style={{ margin: 0 }}>
                {summary.total}
              </Typography.Title>
            </div>
            {(
              [
                [
                  t("admin.audit.byDecision"),
                  summary.byDecision,
                  (key: string) => {
                    const shown = DECISIONS[key];
                    return shown === undefined ? key : t(shown.label);
                  },
                ],
                [t("admin.audit.byActor"), summary.byActor, (key: string) => key],
                [
                  t("admin.audit.byTool"),
                  summary.byTool,
                  (key: string) => {
                    const shown = TOOLS[key];
                    return shown === undefined ? key : t(shown);
                  },
                ],
              ] as const
            ).map(([title, rows, name]) => (
              <div key={title} style={{ minWidth: 150 }}>
                <Typography.Text type="secondary">{title}</Typography.Text>
                <Flex vertical gap={2} style={{ marginTop: 4 }}>
                  {rows.length === 0 ? (
                    <Typography.Text type="secondary">{t("admin.audit.empty")}</Typography.Text>
                  ) : (
                    rows.slice(0, 5).map((row) => (
                      <Typography.Text key={row.key}>
                        {name(row.key)} ×{row.count}
                      </Typography.Text>
                    ))
                  )}
                </Flex>
              </div>
            ))}
            <div style={{ minWidth: 200, flex: 1 }}>
              <Typography.Text type="secondary">{t("admin.audit.byDay")}</Typography.Text>
              <Flex align="flex-end" gap={2} style={{ height: 44, marginTop: 4 }}>
                {(() => {
                  const days = summary.byDay.slice(-30);
                  const peak = Math.max(1, ...days.map((day) => day.count));
                  return days.map((day) => (
                    <Tooltip key={day.day} title={`${day.day} · ${day.count}`}>
                      <Flex
                        vertical
                        justify="flex-end"
                        style={{ flex: 1, height: 44, minWidth: 3 }}
                      >
                        <div
                          style={{
                            height: Math.max(2, Math.round((day.count / peak) * 44)),
                            background: "#3554d1",
                            borderRadius: 2,
                          }}
                        />
                      </Flex>
                    </Tooltip>
                  ));
                })()}
              </Flex>
            </div>
          </Flex>
        </Card>
      )}

      <Table<AuditRecord>
        scroll={{ x: "max-content" }}
        rowKey="n"
        size="small"
        loading={loading}
        dataSource={records}
        pagination={false}
        columns={[
          { title: "#", dataIndex: "n", width: 70 },
          {
            title: t("admin.au.col.time"),
            width: 180,
            render: (_, record) => new Date(record.ts).toLocaleString(locale),
          },
          {
            title: t("admin.au.col.actor"),
            width: 150,
            render: (_, record) =>
              record.actor !== "" ? (
                record.actor
              ) : (
                <Typography.Text
                  type="secondary"
                  title={t("admin.au.uploadedBy", { user: record.uploadedBy })}
                >
                  {t("admin.au.signedOut")}
                </Typography.Text>
              ),
          },
          { title: t("admin.au.col.project"), dataIndex: "project", width: 140, ellipsis: true },
          {
            title: t("admin.au.f.tool"),
            width: 110,
            render: (_, record) => {
              const shown = TOOLS[record.tool];
              return shown === undefined ? record.tool : t(shown);
            },
          },
          {
            title: t("admin.au.col.decision"),
            width: 110,
            render: (_, record) => {
              const shown = DECISIONS[record.decision];
              return (
                <Tag {...(shown?.color === undefined ? {} : { color: shown.color })}>
                  {shown === undefined ? record.decision : t(shown.label)}
                </Tag>
              );
            },
          },
          { title: t("admin.au.col.target"), dataIndex: "target", ellipsis: true },

          {
            title: t("admin.au.col.detail"),
            ellipsis: true,
            render: (_, record) => {
              if (record.tool !== "member") return record.detail;
              const role = ROLE_NAMES[record.detail];
              return role === undefined ? record.detail : t(role);
            },
          },
          {
            title: "",
            width: 90,
            render: (_: unknown, record: AuditRecord) => (
              <Button size="small" type="link" onClick={() => void openTimeline(record)}>
                {t("admin.au.replay")}
              </Button>
            ),
          },
        ]}
      />
      <Drawer
        open={timeline !== undefined}
        onClose={() => setTimeline(undefined)}
        width={560}
        title={
          timeline === undefined
            ? ""
            : t("admin.au.replayTitle", {
                user: timeline.record.actor || timeline.record.uploadedBy,
                log: timeline.record.log,
              })
        }
      >
        {timeline !== undefined && (
          <>
            <Typography.Paragraph type="secondary">
              {t("admin.au.replayNote", { device: timeline.record.device })}
            </Typography.Paragraph>
            <Timeline
              items={timeline.events.map((event) => {
                const shown = DECISIONS[event.decision];
                const toolKey = TOOLS[event.tool];
                return {
                  color:
                    shown?.color === "red"
                      ? "red"
                      : shown?.color === "green"
                        ? "green"
                        : shown?.color === "orange"
                          ? "orange"
                          : "blue",
                  children: (
                    <div style={event.n === timeline.record.n ? { fontWeight: 600 } : {}}>
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {new Date(event.ts).toLocaleString(locale)}
                      </Typography.Text>{" "}
                      {toolKey === undefined ? event.tool : t(toolKey)} ·{" "}
                      <Tag {...(shown?.color === undefined ? {} : { color: shown.color })}>
                        {shown === undefined ? event.decision : t(shown.label)}
                      </Tag>
                      <div style={{ wordBreak: "break-all", fontSize: 12 }}>{event.target}</div>
                      {event.detail !== "" && (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          {event.detail}
                        </Typography.Text>
                      )}
                    </div>
                  ),
                };
              })}
            />
          </>
        )}
      </Drawer>
      {next !== undefined && (
        <Button onClick={() => load(next)} loading={loading} style={{ alignSelf: "center" }}>
          {t("admin.au.more")}
        </Button>
      )}
    </Flex>
  );
}
