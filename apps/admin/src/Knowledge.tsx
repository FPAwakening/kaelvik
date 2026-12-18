import {
  Button,
  App as Feedback,
  Flex,
  Form,
  Input,
  Modal,
  Popconfirm,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import { api, type KnowledgeDoc } from "./api.js";
import { locale, t } from "./i18n.js";
import { Icon } from "./icons.js";
import { PageHeader, SurfaceCard } from "./ui.js";

const KIND_LABEL = {
  doc: "admin.kb.kind.doc",
  spec: "admin.kb.kind.spec",
  mr: "admin.kb.kind.mr",
} as const;

export function Knowledge() {
  const { message } = Feedback.useApp();
  const [docs, setDocs] = useState<KnowledgeDoc[]>([]);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [form] = Form.useForm<{
    kind: string;
    title: string;
    url: string;
    projects: string;
    departments: string;
    body: string;
  }>();

  const refresh = useCallback(() => {
    api
      .knowledge()
      .then(setDocs)
      .catch((error: Error) => message.error(error.message));
  }, [message]);

  useEffect(refresh, [refresh]);

  const add = async () => {
    const values = await form.validateFields();
    setBusy(true);
    try {
      const split = (raw: string) =>
        raw
          .split(/[,，\n]/)
          .map((item) => item.trim())
          .filter((item) => item !== "");
      await api.addKnowledge({
        kind: values.kind,
        title: values.title,
        url: values.url ?? "",
        body: values.body,
        projects: split(values.projects ?? ""),
        departments: split(values.departments ?? ""),
      });
      setOpen(false);
      form.resetFields();
      refresh();
    } catch (error) {
      message.error((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Flex vertical gap={20}>
      <PageHeader
        icon="knowledge"
        title={t("admin.nav.knowledge")}
        subtitle={t("admin.kb.tip")}
        actions={
          <Button
            type="primary"
            icon={<Icon name="plus" size={14} />}
            onClick={() => setOpen(true)}
          >
            {t("admin.kb.add")}
          </Button>
        }
      />

      <SurfaceCard noPadding>
        <Table<KnowledgeDoc>
          scroll={{ x: "max-content" }}
          rowKey="id"
          dataSource={docs}
          pagination={{ pageSize: 20, hideOnSinglePage: true }}
          columns={[
            {
              title: t("admin.kb.col.title"),
              dataIndex: "title",
              render: (title: string, doc) => (
                <Space size="small">
                  <Typography.Text strong>{title}</Typography.Text>
                  {doc.url !== "" && (
                    <Typography.Link href={doc.url} target="_blank" rel="noreferrer">
                      ↗
                    </Typography.Link>
                  )}
                </Space>
              ),
            },
            {
              title: t("admin.kb.col.kind"),
              dataIndex: "kind",
              width: 120,
              render: (kind: keyof typeof KIND_LABEL) => (
                <Tag color="geekblue">{t(KIND_LABEL[kind] ?? "admin.kb.kind.doc")}</Tag>
              ),
            },
            {
              title: t("admin.kb.col.scope"),
              width: 280,
              render: (_: unknown, doc) =>
                doc.projects.length === 0 && doc.departments.length === 0 ? (
                  <Typography.Text type="secondary">{t("admin.kb.scope.all")}</Typography.Text>
                ) : (
                  <Space size={4} wrap>
                    {doc.projects.map((project) => (
                      <Tag key={project}>{project}</Tag>
                    ))}
                    {doc.departments.map((department) => (
                      <Tag key={department} color="cyan">
                        {department}
                      </Tag>
                    ))}
                  </Space>
                ),
            },
            { title: t("admin.kb.col.by"), dataIndex: "addedBy", width: 140 },
            {
              title: t("admin.kb.col.when"),
              dataIndex: "createdAt",
              width: 175,
              render: (at: number) => new Date(at).toLocaleString(locale),
            },
            {
              title: "",
              width: 90,
              align: "right",
              render: (_: unknown, doc) => (
                <Popconfirm
                  title={t("admin.kb.remove.confirm")}
                  onConfirm={() =>
                    api
                      .removeKnowledge(doc.id)
                      .then(refresh)
                      .catch((error: Error) => message.error(error.message))
                  }
                >
                  <Button size="small" danger>
                    {t("admin.kb.remove")}
                  </Button>
                </Popconfirm>
              ),
            },
          ]}
        />
      </SurfaceCard>

      <Modal
        open={open}
        title={t("admin.kb.add")}
        okText={t("admin.kb.add.ok")}
        confirmLoading={busy}
        onOk={() => void add()}
        onCancel={() => setOpen(false)}
        width={640}
      >
        <Form form={form} layout="vertical" initialValues={{ kind: "doc" }}>
          <Form.Item name="kind" label={t("admin.kb.col.kind")} rules={[{ required: true }]}>
            <Select
              options={(["doc", "spec", "mr"] as const).map((kind) => ({
                value: kind,
                label: t(KIND_LABEL[kind]),
              }))}
            />
          </Form.Item>
          <Form.Item
            name="title"
            label={t("admin.kb.col.title")}
            rules={[{ required: true, message: t("admin.kb.title.required") }]}
          >
            <Input maxLength={300} />
          </Form.Item>
          <Form.Item name="url" label="URL">
            <Input placeholder="https://" maxLength={2000} />
          </Form.Item>
          <Form.Item
            name="projects"
            label={t("admin.kb.projects")}
            extra={t("admin.kb.projects.tip")}
          >
            <Input placeholder="owner/repo-a, owner/repo-b" />
          </Form.Item>
          <Form.Item
            name="departments"
            label={t("admin.kb.departments")}
            extra={t("admin.kb.projects.tip")}
          >
            <Input />
          </Form.Item>
          <Form.Item
            name="body"
            label={t("admin.kb.body")}
            rules={[{ required: true, message: t("admin.kb.body.required") }]}
          >
            <Input.TextArea rows={10} />
          </Form.Item>
        </Form>
      </Modal>
    </Flex>
  );
}
