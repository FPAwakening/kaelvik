import type { Project } from "@kaelvik/protocol";
import {
  Alert,
  Button,
  Checkbox,
  App as Feedback,
  Flex,
  Input,
  Select,
  Table,
  Tag,
  Typography,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import { api, type Ticket } from "./api.js";
import { t } from "./i18n.js";
import { PageHeader, SurfaceCard } from "./ui.js";

export function Tickets() {
  const { message } = Feedback.useApp();
  const [configured, setConfigured] = useState(true);
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [repo, setRepo] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [submitBase, setSubmitBase] = useState("");
  const [submitTitle, setSubmitTitle] = useState("");
  const [running, setRunning] = useState<string>();

  const refresh = useCallback(() => {
    api
      .tickets()
      .then((result) => {
        setConfigured(result.configured);
        setTickets(result.tickets);
      })
      .catch((error: Error) => message.error(error.message));
  }, [message]);

  useEffect(() => {
    refresh();
    void api.projects().then(setProjects);
  }, [refresh]);

  const run = async (key: string) => {
    if (repo === undefined) {
      message.warning(t("admin.tk.repo.first"));
      return;
    }
    setRunning(key);
    try {
      await api.runTicket(
        key,
        repo,
        submitting ? { base: submitBase.trim(), title: submitTitle.trim() } : undefined,
      );
      message.success(t("admin.tk.queued"));
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setRunning(undefined);
    }
  };

  return (
    <Flex vertical gap={20}>
      <PageHeader icon="tickets" title={t("admin.nav.tickets")} subtitle={t("admin.tk.tip")} />
      {!configured && <Alert type="warning" showIcon message={t("admin.tk.unconfigured")} />}

      <SurfaceCard noPadding>
        <div className="adm-toolbar">
          <Flex gap={10} align="center" wrap="wrap">
            <Typography.Text strong style={{ whiteSpace: "nowrap" }}>
              {t("admin.rn.project")}
            </Typography.Text>
            <Select
              style={{ minWidth: 300 }}
              placeholder={t("admin.rn.repo")}
              value={repo}
              onChange={setRepo}
              options={projects.map((project) => ({
                value: project.key,
                label: `${project.key}（${project.name}）`,
              }))}
            />
            <Checkbox
              checked={submitting}
              onChange={(event) => setSubmitting(event.target.checked)}
            >
              {t("admin.rn.submit")}
            </Checkbox>
            {submitting && (
              <>
                <Input
                  style={{ width: 150 }}
                  placeholder={t("admin.rn.base")}
                  value={submitBase}
                  onChange={(event) => setSubmitBase(event.target.value)}
                />
                <Input
                  style={{ width: 280 }}
                  placeholder={t("admin.rn.reviewTitle")}
                  value={submitTitle}
                  onChange={(event) => setSubmitTitle(event.target.value)}
                />
              </>
            )}
          </Flex>
        </div>

        <Table<Ticket>
          scroll={{ x: "max-content" }}
          rowKey="key"
          dataSource={tickets}
          pagination={{ pageSize: 20, hideOnSinglePage: true }}
          columns={[
            {
              title: t("admin.tk.col.key"),
              dataIndex: "key",
              width: 140,
              render: (key: string, ticket) =>
                ticket.url === "" ? (
                  <Typography.Text code>{key}</Typography.Text>
                ) : (
                  <Typography.Link href={ticket.url} target="_blank" rel="noreferrer">
                    {key}
                  </Typography.Link>
                ),
            },
            { title: t("admin.tk.col.title"), dataIndex: "title" },
            {
              title: t("admin.tk.col.status"),
              dataIndex: "status",
              width: 140,
              render: (status: string) => <Tag color="blue">{status}</Tag>,
            },
            { title: t("admin.tk.col.assignee"), dataIndex: "assignee", width: 160 },
            {
              title: "",
              width: 110,
              align: "right",
              render: (_: unknown, ticket) => (
                <Button
                  size="small"
                  type="primary"
                  loading={running === ticket.key}
                  onClick={() => void run(ticket.key)}
                >
                  {t("admin.tk.run")}
                </Button>
              ),
            },
          ]}
        />
      </SurfaceCard>
    </Flex>
  );
}
