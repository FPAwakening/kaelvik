import type { MessageKey } from "@kaelvik/i18n";
import type { Member, Project, ProjectRole } from "@kaelvik/protocol";
import {
  App,
  Button,
  Card,
  Checkbox,
  Empty,
  Flex,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import { ApiFailure, api } from "./api.js";
import { t } from "./i18n.js";
import { Icon } from "./icons.js";
import { PageHeader, SurfaceCard, UserAvatar } from "./ui.js";

const ROLES: { value: ProjectRole; label: MessageKey }[] = [
  { value: "maintainer", label: "admin.pj.role.maintainer" },
  { value: "developer", label: "admin.pj.role.developer" },
  { value: "reader", label: "admin.pj.role.reader" },
];

const REFUSALS: Record<string, MessageKey> = {
  invalid_key: "admin.pj.e.key",
  exists: "admin.pj.e.exists",
  no_such_project: "admin.pj.e.noProject",
  no_such_member: "admin.pj.e.noMember",
  invalid_role: "admin.pj.e.role",
  no_policy: "admin.pj.e.noPolicy",
};

export function Projects() {
  const { message } = App.useApp();
  const [projects, setProjects] = useState<Project[]>();
  const [people, setPeople] = useState<Member[]>([]);
  const [registerOpen, setRegisterOpen] = useState(false);
  const [form] = Form.useForm<{
    key: string;
    name?: string;
    restricted?: boolean;
    submitApproval?: boolean;
  }>();

  const load = useCallback(async () => {
    const [list, directory] = await Promise.all([api.projects(), api.members()]);
    setProjects(list);
    setPeople(directory.members.filter((member) => member.status === "active"));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const change = async (work: () => Promise<unknown>, done: MessageKey): Promise<boolean> => {
    try {
      await work();
      message.success(t(done));
      await load();
      return true;
    } catch (error) {
      const refusal = error instanceof ApiFailure ? REFUSALS[error.code] : undefined;
      message.error(refusal === undefined ? (error as Error).message : t(refusal));
      await load();
      return false;
    }
  };

  return (
    <Flex vertical gap={20}>
      <PageHeader
        icon="projects"
        title={t("admin.pj.title")}
        subtitle={t("admin.pj.note")}
        actions={
          <Button
            type="primary"
            icon={<Icon name="plus" size={14} />}
            onClick={() => {
              form.resetFields();
              setRegisterOpen(true);
            }}
          >
            {t("admin.pj.register")}
          </Button>
        }
      />

      {projects === undefined ? (
        <Card loading />
      ) : projects.length === 0 ? (
        <SurfaceCard>
          <Empty description={t("admin.pj.empty")} />
        </SurfaceCard>
      ) : (
        projects.map((project) => {
          const outside = people.filter(
            (person) => !project.members.some((member) => member.userId === person.id),
          );
          return (
            <SurfaceCard
              key={project.id}
              title={
                <Flex align="center" gap={8} wrap="wrap">
                  <span>{project.name}</span>
                  <Typography.Text
                    type="secondary"
                    style={{ fontWeight: 400, fontFamily: "var(--adm-mono)", fontSize: 12.5 }}
                  >
                    {project.key}
                  </Typography.Text>
                  {project.restricted && <Tag color="red">{t("admin.pj.secret")}</Tag>}
                  {project.submitApproval && <Tag color="orange">{t("admin.pj.approval")}</Tag>}
                  {(project.dailyTokens ?? 0) > 0 && (
                    <Tag color="blue">
                      {t("admin.pj.quotaTag", { n: project.dailyTokens ?? 0 })}
                    </Tag>
                  )}
                </Flex>
              }
              extra={
                <Flex gap={12} align="center" wrap="wrap">
                  <InputNumber
                    key={`${project.id}:${project.dailyTokens ?? 0}`}
                    size="small"
                    min={0}
                    step={100000}
                    defaultValue={project.dailyTokens ?? 0}
                    addonBefore={t("admin.pj.quota")}
                    style={{ width: 220 }}
                    onBlur={(event) => {
                      const parsed = Number(event.target.value);
                      const value = Number.isInteger(parsed) && parsed >= 0 ? parsed : 0;
                      if (value === (project.dailyTokens ?? 0)) return;
                      void change(
                        () => api.projectDailyTokens(project.id, value),
                        "admin.pj.quotaSaved",
                      );
                    }}
                  />
                  <Checkbox
                    checked={project.restricted}
                    onChange={(event) =>
                      void change(
                        () => api.restrictProject(project.id, event.target.checked),
                        event.target.checked ? "admin.pj.secretOn" : "admin.pj.secretOff",
                      )
                    }
                  >
                    {t("admin.pj.secret")}
                  </Checkbox>
                  <Checkbox
                    checked={project.submitApproval}
                    onChange={(event) =>
                      void change(
                        () => api.submitApprovalProject(project.id, event.target.checked),
                        event.target.checked ? "admin.pj.approvalOn" : "admin.pj.approvalOff",
                      )
                    }
                  >
                    {t("admin.pj.approval")}
                  </Checkbox>
                  <Popconfirm
                    title={t("admin.pj.unregisterAsk", { key: project.key })}
                    description={t("admin.pj.unregisterSub")}
                    onConfirm={() =>
                      void change(() => api.removeProject(project.id), "admin.pj.unregistered")
                    }
                  >
                    <Button danger size="small">
                      {t("admin.pj.unregister")}
                    </Button>
                  </Popconfirm>
                </Flex>
              }
              noPadding
            >
              <Table
                scroll={{ x: "max-content" }}
                rowKey="userId"
                size="small"
                pagination={false}
                dataSource={project.members}
                locale={{ emptyText: t("admin.pj.noMembers") }}
                columns={[
                  {
                    title: t("admin.pj.member"),
                    render: (_, member) => (
                      <Flex align="center" gap={8}>
                        <UserAvatar name={member.name} login={member.login} size={26} />
                        <span>{member.name}</span>
                        <Typography.Text type="secondary">@{member.login}</Typography.Text>
                      </Flex>
                    ),
                  },
                  {
                    title: t("admin.pj.role"),
                    width: 170,
                    render: (_, member) => (
                      <Select
                        size="small"
                        value={member.role}
                        options={ROLES.map((role) => ({ ...role, label: t(role.label) }))}
                        style={{ width: 124 }}
                        onChange={(role) =>
                          void change(
                            () => api.setProjectMember(project.id, member.userId, role),
                            "admin.pj.roleSet",
                          )
                        }
                      />
                    ),
                  },
                  {
                    title: t("admin.rv.col.actions"),
                    width: 100,
                    align: "right",
                    render: (_, member) => (
                      <Button
                        size="small"
                        onClick={() =>
                          void change(
                            () => api.setProjectMember(project.id, member.userId, null),
                            "admin.pj.removed",
                          )
                        }
                      >
                        {t("admin.pj.remove")}
                      </Button>
                    ),
                  },
                ]}
              />
              {outside.length > 0 && (
                <div style={{ padding: "12px 16px", borderTop: "1px solid var(--adm-border)" }}>
                  <Select
                    showSearch
                    optionFilterProp="label"
                    placeholder={t("admin.pj.addMember")}
                    style={{ width: 280 }}
                    value={null}
                    options={outside.map((person) => ({
                      value: person.id,
                      label: `${person.name} (@${person.login})`,
                    }))}
                    onChange={(userId: string | null) => {
                      if (userId !== null) {
                        void change(
                          () => api.setProjectMember(project.id, userId, "developer"),
                          "admin.pj.added",
                        );
                      }
                    }}
                  />
                </div>
              )}
            </SurfaceCard>
          );
        })
      )}

      <Modal
        open={registerOpen}
        title={t("admin.pj.register")}
        onCancel={() => setRegisterOpen(false)}
        onOk={() => form.submit()}
        destroyOnHidden
      >
        <Form
          form={form}
          layout="vertical"
          onFinish={async ({ key, name, restricted, submitApproval }) => {
            const ok = await change(
              () =>
                api.createProject(key, name ?? "", restricted === true, submitApproval === true),
              "admin.pj.registered",
            );
            if (ok) {
              form.resetFields();
              setRegisterOpen(false);
            }
          }}
        >
          <Form.Item
            name="key"
            label="Repository (owner/repo)"
            rules={[{ required: true, message: t("admin.pj.needKey") }]}
          >
            <Input placeholder={t("admin.pj.key.ph")} />
          </Form.Item>
          <Form.Item name="name" label={t("admin.me.displayName")}>
            <Input placeholder={t("admin.pj.name.ph")} />
          </Form.Item>
          <Space direction="vertical">
            <Form.Item name="restricted" valuePropName="checked" noStyle>
              <Checkbox>{t("admin.pj.restricted")}</Checkbox>
            </Form.Item>
            <Form.Item name="submitApproval" valuePropName="checked" noStyle>
              <Checkbox>{t("admin.pj.approval")}</Checkbox>
            </Form.Item>
          </Space>
        </Form>
      </Modal>
    </Flex>
  );
}
