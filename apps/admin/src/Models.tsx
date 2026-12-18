import type { MessageKey } from "@kaelvik/i18n";
import type { OrgModel } from "@kaelvik/protocol";
import {
  Alert,
  Button,
  App as Feedback,
  Flex,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Typography,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import { api } from "./api.js";
import { locale, t } from "./i18n.js";
import { Icon } from "./icons.js";
import { PageHeader, SurfaceCard } from "./ui.js";

const PREFIX = "KAELVIK_MODEL_KEY_";

/** A new model's starting values. */
export function blankModel(): OrgModel {
  return {
    key: "",
    label: "",
    baseUrl: "https://",
    model: "",
    keyEnv: PREFIX,
    contextTokens: 128_000,
    dailyTokens: 0,
    roles: [],
    projects: [],
    inputPrice: 0,
    outputPrice: 0,
    cacheReadPrice: 0,
    cacheWritePrice: 0,
    isDefault: false,
    enabled: true,
    internal: false,
    protocol: "openai",
  };
}

/** Common OpenAI-compatible providers, to fill the address and a sensible variable name. */
const PROVIDERS: { label: MessageKey; baseUrl: string; model: string; key: string }[] = [
  {
    label: "admin.mo.p.deepseek",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-chat",
    key: "deepseek",
  },
  {
    label: "admin.mo.p.qwen",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    model: "qwen-plus",
    key: "qwen",
  },
  {
    label: "admin.mo.p.glm",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    model: "glm-4-plus",
    key: "glm",
  },
  {
    label: "admin.mo.p.kimi",
    baseUrl: "https://api.moonshot.cn/v1",
    model: "moonshot-v1-32k",
    key: "kimi",
  },
  { label: "admin.mo.p.local", baseUrl: "http://127.0.0.1:8000/v1", model: "", key: "local" },
];

/** The gateway's models: who may use which, how much, and at what price. */
export function Models() {
  const { message } = Feedback.useApp();
  const [rows, setRows] = useState<OrgModel[]>();
  const [projectKeys, setProjectKeys] = useState<string[]>([]);
  const [editing, setEditing] = useState<{ model: OrgModel; fresh: boolean }>();
  const [form] = Form.useForm<OrgModel>();
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string }>();

  const load = useCallback(async () => {
    setRows(await api.models());
    setProjectKeys((await api.projects().catch(() => [])).map((project) => project.key));
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const open = (model: OrgModel, fresh: boolean) => {
    setResult(undefined);
    setEditing({ model, fresh });
    form.setFieldsValue(model);
  };

  const values = async (): Promise<OrgModel> => ({
    ...(editing?.model ?? blankModel()),
    ...(await form.validateFields()),
  });

  const save = async () => {
    const model = await values();
    try {
      await api.saveModel(model);
      message.success(t("admin.mo.saved", { label: model.label || model.key }));
      setEditing(undefined);
      await load();
    } catch (error) {
      message.error((error as Error).message);
    }
  };

  const test = async () => {
    const model = await values();
    setTesting(true);
    try {
      const outcome = await api.testModel(model);
      setResult({
        ok: outcome.ok,
        text: outcome.ok
          ? t("admin.mo.testOk", { ms: outcome.ms })
          : t("admin.mo.testFail", {
              status: outcome.status === undefined ? "" : `（${outcome.status}）`,
              error: outcome.message,
            }),
      });
    } catch (error) {
      setResult({ ok: false, text: (error as Error).message });
    } finally {
      setTesting(false);
    }
  };

  return (
    <Flex vertical gap={20}>
      <PageHeader
        icon="models"
        title={t("admin.mo.title")}
        actions={
          <Button
            type="primary"
            icon={<Icon name="plus" size={14} />}
            onClick={() => open(blankModel(), true)}
          >
            {t("admin.mo.add")}
          </Button>
        }
      />
      <Typography.Text type="secondary" style={{ marginTop: -10 }}>
        {t("admin.mo.note1")} <code>{PREFIX}</code> {t("admin.mo.note2")}{" "}
        <code>KAELVIK_MODEL_*</code> {t("admin.mo.note3")}
      </Typography.Text>
      <SurfaceCard noPadding>
        <Table<OrgModel>
          rowKey="key"
          loading={rows === undefined}
          dataSource={rows ?? []}
          pagination={false}
          scroll={{ x: 1200 }}
          locale={{ emptyText: t("admin.mo.empty") }}
          columns={[
            {
              title: t("admin.usage.model"),
              width: 220,
              render: (_, row) => (
                <Space direction="vertical" size={0}>
                  <Space size={6}>
                    <Typography.Text strong>{row.label}</Typography.Text>
                    {row.isDefault && <Tag color="blue">{t("admin.mo.default")}</Tag>}
                    {row.internal && <Tag color="green">{t("admin.mo.internal")}</Tag>}
                    {!row.enabled && <Tag>{t("admin.mo.off")}</Tag>}
                  </Space>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {row.key} · {row.model}
                  </Typography.Text>
                </Space>
              ),
            },
            {
              title: t("admin.mo.url"),
              render: (_, row) => (
                <Typography.Text style={{ fontSize: 12 }} ellipsis={{ tooltip: row.baseUrl }}>
                  {row.baseUrl}
                </Typography.Text>
              ),
            },
            {
              title: t("admin.mo.keyEnv"),
              width: 220,
              render: (_, row) =>
                row.keyPresent === true ? (
                  <Tag color="green">{row.keyEnv}</Tag>
                ) : (
                  <Tag color="red" title={t("admin.mo.noEnv")}>
                    {t("admin.mo.unset", { env: row.keyEnv })}
                  </Tag>
                ),
            },
            {
              title: t("admin.mo.who"),
              width: 200,
              render: (_, row) =>
                row.roles.length === 0 && row.projects.length === 0 ? (
                  t("admin.mo.everyone")
                ) : (
                  <Space size={4} wrap>
                    {row.roles.map((role) => (
                      <Tag key={role}>
                        {role === "admin" ? t("admin.mo.admin") : t("admin.mo.member")}
                      </Tag>
                    ))}
                    {row.projects.map((project) => (
                      <Tag key={project} color="purple">
                        {project}
                      </Tag>
                    ))}
                  </Space>
                ),
            },
            {
              title: t("admin.mo.daily"),
              width: 130,
              align: "right",
              render: (_, row) =>
                row.dailyTokens > 0
                  ? row.dailyTokens.toLocaleString(locale)
                  : t("admin.mo.unlimited"),
            },
            {
              title: t("admin.mo.price"),
              width: 170,
              align: "right",
              render: (_, row) =>
                row.inputPrice === 0 && row.outputPrice === 0
                  ? "—"
                  : t("admin.mo.priceOf", { input: row.inputPrice, output: row.outputPrice }),
            },
            {
              title: "",
              width: 140,
              render: (_, row) => (
                <Space>
                  <Button size="small" onClick={() => open(row, false)}>
                    {t("admin.mo.edit")}
                  </Button>
                  <Popconfirm
                    title={t("admin.mo.deleteAsk", { label: row.label })}
                    description={t("admin.mo.deleteSub")}
                    onConfirm={async () => {
                      await api.removeModel(row.key);
                      await load();
                    }}
                  >
                    <Button size="small" danger>
                      {t("admin.mo.delete")}
                    </Button>
                  </Popconfirm>
                </Space>
              ),
            },
          ]}
        />
      </SurfaceCard>
      <Modal
        open={editing !== undefined}
        title={
          editing?.fresh
            ? t("admin.mo.add")
            : t("admin.mo.editTitle", { label: editing?.model.label ?? "" })
        }
        onCancel={() => setEditing(undefined)}
        width={640}
        footer={[
          <Button key="test" loading={testing} onClick={() => void test()}>
            {t("admin.mo.test")}
          </Button>,
          <Button key="cancel" onClick={() => setEditing(undefined)}>
            {t("admin.signin.cancel")}
          </Button>,
          <Button key="save" type="primary" onClick={() => void save()}>
            {t("admin.mo.save")}
          </Button>,
        ]}
      >
        {editing?.fresh && (
          <Select
            style={{ width: "100%", marginBottom: 12 }}
            placeholder={t("admin.mo.provider")}
            options={PROVIDERS.map((item) => ({ value: item.label, label: t(item.label) }))}
            onChange={(label: string) => {
              const item = PROVIDERS.find((provider) => provider.label === label);
              if (item === undefined) return;
              form.setFieldsValue({
                key: item.key,
                label: t(item.label),
                baseUrl: item.baseUrl,
                model: item.model,
                keyEnv: `${PREFIX}${item.key.toUpperCase()}`,
              });
            }}
          />
        )}
        <Form form={form} layout="vertical" requiredMark={false}>
          <Flex gap={12}>
            <Form.Item
              name="key"
              label={t("admin.mo.f.key")}
              style={{ flex: 1 }}
              rules={[
                { required: true, message: t("admin.mo.f.required") },
                { pattern: /^[a-z0-9][a-z0-9_-]*$/, message: t("admin.mo.f.keyPat") },
              ]}
            >
              <Input disabled={editing?.fresh === false} placeholder="deepseek" />
            </Form.Item>
            <Form.Item name="label" label={t("admin.mo.f.label")} style={{ flex: 1 }}>
              <Input placeholder="DeepSeek" />
            </Form.Item>
          </Flex>
          <Flex gap={12}>
            <Form.Item
              name="baseUrl"
              label={t("admin.mo.f.url")}
              style={{ flex: 1 }}
              rules={[{ required: true, type: "url", message: t("admin.mo.f.urlBad") }]}
            >
              <Input />
            </Form.Item>
            <Form.Item
              name="protocol"
              label={t("admin.mo.f.protocol")}
              extra={t("admin.mo.f.protocolSub")}
            >
              <Select
                style={{ width: 190 }}
                options={[
                  { value: "openai", label: "OpenAI chat" },
                  { value: "anthropic", label: "Anthropic messages" },
                ]}
              />
            </Form.Item>
          </Flex>
          <Flex gap={12}>
            <Form.Item
              name="model"
              label={t("admin.mo.f.model")}
              style={{ flex: 1 }}
              rules={[{ required: true, message: t("admin.mo.f.required") }]}
            >
              <Input />
            </Form.Item>
            <Form.Item
              name="keyEnv"
              label={t("admin.mo.f.keyEnv")}
              style={{ flex: 1 }}
              rules={[
                {
                  pattern: new RegExp(`^${PREFIX}[A-Z0-9_]+$`),
                  message: t("admin.mo.f.envPat", { prefix: PREFIX }),
                },
              ]}
            >
              <Input />
            </Form.Item>
          </Flex>
          <Flex gap={12} wrap>
            <Form.Item name="contextTokens" label={t("admin.mo.f.context")}>
              <InputNumber min={1000} step={1000} style={{ width: 160 }} />
            </Form.Item>
            <Form.Item name="dailyTokens" label={t("admin.mo.f.daily")}>
              <InputNumber min={0} step={10000} style={{ width: 160 }} />
            </Form.Item>
            <Form.Item name="inputPrice" label={t("admin.mo.f.inputPrice")}>
              <InputNumber min={0} step={0.1} style={{ width: 130 }} />
            </Form.Item>
            <Form.Item name="outputPrice" label={t("admin.mo.f.outputPrice")}>
              <InputNumber min={0} step={0.1} style={{ width: 130 }} />
            </Form.Item>
            <Form.Item name="cacheReadPrice" label={t("admin.mo.f.cacheReadPrice")}>
              <InputNumber min={0} step={0.1} style={{ width: 130 }} />
            </Form.Item>
            <Form.Item name="cacheWritePrice" label={t("admin.mo.f.cacheWritePrice")}>
              <InputNumber min={0} step={0.1} style={{ width: 130 }} />
            </Form.Item>
          </Flex>
          <Form.Item
            name="internal"
            label={t("admin.mo.internal")}
            valuePropName="checked"
            extra={t("admin.mo.f.internalSub")}
          >
            <Switch />
          </Form.Item>
          <Form.Item name="roles" label={t("admin.mo.f.roles")}>
            <Select
              mode="multiple"
              options={[
                { value: "admin", label: t("admin.mo.admin") },
                { value: "member", label: t("admin.mo.member") },
              ]}
            />
          </Form.Item>
          <Form.Item
            name="projects"
            label={t("admin.mo.f.projects")}
            extra={t("admin.mo.f.projectsSub")}
          >
            <Select
              mode="tags"
              tokenSeparators={[",", " "]}
              options={projectKeys.map((key) => ({ value: key, label: key }))}
            />
          </Form.Item>
          <Flex gap={24}>
            <Form.Item name="isDefault" label={t("admin.mo.f.isDefault")} valuePropName="checked">
              <Switch />
            </Form.Item>
            <Form.Item name="enabled" label={t("admin.mo.f.enabled")} valuePropName="checked">
              <Switch />
            </Form.Item>
          </Flex>
        </Form>
        {result !== undefined && (
          <Alert type={result.ok ? "success" : "error"} showIcon message={result.text} />
        )}
      </Modal>
    </Flex>
  );
}
