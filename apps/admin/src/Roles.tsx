import type { MessageKey } from "@kaelvik/i18n";
import type { Member, SessionUser } from "@kaelvik/protocol";
import {
  Alert,
  App,
  Button,
  Checkbox,
  DatePicker,
  Flex,
  Form,
  Input,
  Modal,
  Popconfirm,
  Radio,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from "antd";
import dayjs from "dayjs";
import { useCallback, useEffect, useState } from "react";
import {
  ApiFailure,
  api,
  CAPABILITIES,
  type Capability,
  type EeOrgRole,
  type EeRoleGrant,
} from "./api.js";
import { locale, t } from "./i18n.js";
import { Icon } from "./icons.js";
import { PageHeader, SurfaceCard, UserAvatar } from "./ui.js";

const REFUSALS: Record<string, MessageKey> = {
  invalid_name: "admin.ro.e.name",
  invalid_capabilities: "admin.ro.e.capabilities",
  invalid_expiry: "admin.ro.e.expiry",
  unknown_base: "admin.ro.e.base",
  no_such_member: "admin.ro.e.noMember",
  no_such_role: "admin.ro.e.noRole",
  role_exists: "admin.ro.e.exists",
  already_granted: "admin.ro.e.granted",
  duty_conflict: "admin.ro.e.dutyConflict",
};

export const CAPABILITY_LABELS: Record<(typeof CAPABILITIES)[number], MessageKey> = {
  "console.read": "admin.ro.cap.consoleRead",
  "policy.manage": "admin.ro.cap.policyManage",
  "audit.read": "admin.ro.cap.auditRead",
  "replay.read": "admin.ro.cap.replayRead",
  "members.manage": "admin.ro.cap.membersManage",
  "projects.manage": "admin.ro.cap.projectsManage",
  "approvals.decide": "admin.ro.cap.approvalsDecide",
  "runner.manage": "admin.ro.cap.runnerManage",
  "models.manage": "admin.ro.cap.modelsManage",
  "knowledge.manage": "admin.ro.cap.knowledgeManage",
  "agent.use": "admin.ro.cap.agentUse",
};

type DutyKind = "admin" | "security" | "audit" | "neutral";

const ADMIN_CAPS = new Set<string>([
  "members.manage",
  "projects.manage",
  "runner.manage",
  "models.manage",
]);
const SECURITY_CAPS = new Set<string>(["policy.manage", "approvals.decide"]);
const AUDIT_CAPS = new Set<string>(["audit.read", "replay.read"]);

function dutiesFor(capabilities: readonly string[]): DutyKind[] {
  const found: DutyKind[] = [];
  if (capabilities.some((c) => ADMIN_CAPS.has(c))) found.push("admin");
  if (capabilities.some((c) => SECURITY_CAPS.has(c))) found.push("security");
  if (capabilities.some((c) => AUDIT_CAPS.has(c))) found.push("audit");
  return found.length === 0 ? ["neutral"] : found;
}

const DUTY_TAG: Record<DutyKind, { color: string; key: MessageKey }> = {
  admin: { color: "geekblue", key: "admin.ro.duty.admin" },
  security: { color: "gold", key: "admin.ro.duty.security" },
  audit: { color: "purple", key: "admin.ro.duty.audit" },
  neutral: { color: "default", key: "admin.ro.duty.neutral" },
};

const ROLE_PRESETS: readonly {
  id: string;
  titleKey: MessageKey;
  descKey: MessageKey;
  duty: DutyKind;
  capabilities: readonly Capability[];
}[] = [
  {
    id: "platform-admin",
    titleKey: "admin.ro.preset.platformAdmin",
    descKey: "admin.ro.preset.platformAdminDesc",
    duty: "admin",
    capabilities: [
      "console.read",
      "members.manage",
      "projects.manage",
      "runner.manage",
      "models.manage",
      "knowledge.manage",
    ],
  },
  {
    id: "security-officer",
    titleKey: "admin.ro.preset.secOfficer",
    descKey: "admin.ro.preset.secOfficerDesc",
    duty: "security",
    capabilities: ["console.read", "policy.manage", "approvals.decide"],
  },
  {
    id: "auditor",
    titleKey: "admin.ro.preset.auditor",
    descKey: "admin.ro.preset.auditorDesc",
    duty: "audit",
    capabilities: ["console.read", "audit.read", "replay.read"],
  },
  {
    id: "tech-lead",
    titleKey: "admin.ro.preset.lead",
    descKey: "admin.ro.preset.leadDesc",
    duty: "admin",
    capabilities: [
      "console.read",
      "projects.manage",
      "runner.manage",
      "knowledge.manage",
      "agent.use",
    ],
  },
  {
    id: "developer",
    titleKey: "admin.ro.preset.developer",
    descKey: "admin.ro.preset.developerDesc",
    duty: "neutral",
    capabilities: ["agent.use"],
  },
  {
    id: "observer",
    titleKey: "admin.ro.preset.guest",
    descKey: "admin.ro.preset.guestDesc",
    duty: "neutral",
    capabilities: ["console.read"],
  },
];

const when = (iso: string | null) =>
  iso === null ? t("admin.ro.never") : new Date(iso).toLocaleString(locale);

type RoleDraft = { name: string; basedOn?: string; capabilities: string[] };
type GrantDraft = {
  user: string;
  roleId: string;
  duration: "permanent" | "2h" | "24h" | "7d" | "custom";
  expires?: dayjs.Dayjs;
  note?: string;
};

export function Roles({ me: _me }: { me: SessionUser }) {
  const { message } = App.useApp();
  const [roles, setRoles] = useState<EeOrgRole[]>();
  const [grants, setGrants] = useState<EeRoleGrant[]>([]);
  const [people, setPeople] = useState<Member[]>([]);
  const [editing, setEditing] = useState<EeOrgRole | "new" | undefined>();
  const [granting, setGranting] = useState(false);
  const [roleForm] = Form.useForm<RoleDraft>();
  const [grantForm] = Form.useForm<GrantDraft>();
  const durationChoice = Form.useWatch("duration", grantForm) ?? "permanent";

  const load = useCallback(async () => {
    const [defined, attached, directory] = await Promise.all([
      api.eeRoles(),
      api.eeGrants(),
      api.members(),
    ]);
    setRoles(defined);
    setGrants(attached);
    setPeople(directory.members.filter((member) => member.status === "active"));
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const work = async (job: () => Promise<unknown>, done: MessageKey) => {
    try {
      await job();
      message.success(t(done));
      setEditing(undefined);
      setGranting(false);
    } catch (error) {
      const refusal = error instanceof ApiFailure ? REFUSALS[error.code] : undefined;
      message.error(refusal === undefined ? (error as Error).message : t(refusal));
    }
    await load();
  };

  const openEdit = (role: EeOrgRole | "new") => {
    setEditing(role);
    roleForm.setFieldsValue(
      role === "new"
        ? { name: "", capabilities: ["console.read"] }
        : { name: role.name, capabilities: [...role.capabilities] },
    );
  };

  const saveRole = async (draft: RoleDraft) => {
    const basedOn =
      draft.basedOn === undefined || draft.basedOn === "" ? {} : { basedOn: draft.basedOn };
    if (editing === "new") {
      await work(
        () => api.eeCreateRole({ name: draft.name, ...basedOn, capabilities: draft.capabilities }),
        "admin.ro.done.created",
      );
    } else if (editing !== undefined) {
      await work(
        () =>
          api.eeUpdateRole(editing.id, {
            ...(draft.name !== editing.name ? { name: draft.name } : {}),
            capabilities: draft.capabilities,
          }),
        "admin.ro.done.saved",
      );
    }
  };

  const saveGrant = async (draft: GrantDraft) => {
    let expiresAt: number | undefined;
    const now = Date.now();
    if (draft.duration === "2h") expiresAt = now + 2 * 3_600_000;
    else if (draft.duration === "24h") expiresAt = now + 24 * 3_600_000;
    else if (draft.duration === "7d") expiresAt = now + 7 * 86_400_000;
    else if (draft.duration === "custom" && draft.expires !== undefined) {
      expiresAt = draft.expires.valueOf();
    }
    await work(
      () =>
        api.eeGrant({
          user: draft.user,
          roleId: draft.roleId,
          ...(expiresAt === undefined ? {} : { expiresAt }),
          ...(draft.note === undefined || draft.note === "" ? {} : { note: draft.note }),
        }),
      "admin.ro.done.granted",
    );
  };

  const existingNames = new Set((roles ?? []).map((r) => r.name.toLowerCase()));

  return (
    <Flex vertical gap={20}>
      <PageHeader
        icon="roles"
        title={t("admin.ro.title")}
        subtitle={t("admin.ro.subtitle")}
        actions={
          <>
            <Button
              onClick={() => {
                grantForm.setFieldsValue({ duration: "permanent" });
                setGranting(true);
              }}
              disabled={(roles ?? []).length === 0}
            >
              {t("admin.ro.grant.new")}
            </Button>
            <Button
              type="primary"
              icon={<Icon name="plus" size={14} />}
              onClick={() => openEdit("new")}
            >
              {t("admin.ro.new")}
            </Button>
          </>
        }
      />

      <Alert type="info" showIcon message={t("admin.ro.dutyNote")} />

      {/* Six Built-in Standard Role Templates */}
      <SurfaceCard title={t("admin.ro.presetsTitle")} subtitle={t("admin.ro.presetsSub")}>
        <div className="adm-preset-grid">
          {ROLE_PRESETS.map((preset) => {
            const name = t(preset.titleKey);
            const added = existingNames.has(name.toLowerCase());
            const dutyMeta = DUTY_TAG[preset.duty];
            return (
              <div key={preset.id} className="adm-preset-card">
                <div>
                  <Flex justify="space-between" align="center" gap={8}>
                    <Typography.Text strong style={{ fontSize: 14.5 }}>
                      {name}
                    </Typography.Text>
                    <Tag color={dutyMeta.color}>{t(dutyMeta.key)}</Tag>
                  </Flex>
                  <Typography.Paragraph
                    type="secondary"
                    style={{ fontSize: 12.5, margin: "6px 0 10px" }}
                  >
                    {t(preset.descKey)}
                  </Typography.Paragraph>
                  <Flex gap={4} wrap="wrap">
                    {preset.capabilities.map((cap) => (
                      <Tag key={cap} style={{ fontSize: 11.5 }}>
                        {t(CAPABILITY_LABELS[cap])}
                      </Tag>
                    ))}
                  </Flex>
                </div>
                <Flex justify="flex-end">
                  <Button
                    size="small"
                    type={added ? "default" : "primary"}
                    disabled={added}
                    onClick={() =>
                      void work(
                        () =>
                          api.eeCreateRole({
                            name,
                            capabilities: [...preset.capabilities],
                          }),
                        "admin.ro.presetCreated",
                      )
                    }
                  >
                    {t(added ? "admin.ro.presetAdded" : "admin.ro.usePreset")}
                  </Button>
                </Flex>
              </div>
            );
          })}
        </div>
      </SurfaceCard>

      {/* Defined Custom & Instantiated Roles */}
      <SurfaceCard
        title={t("admin.ro.title")}
        extra={
          <Button size="small" onClick={() => openEdit("new")}>
            {t("admin.ro.new")}
          </Button>
        }
        noPadding
      >
        <Table<EeOrgRole>
          scroll={{ x: "max-content" }}
          rowKey="id"
          loading={roles === undefined}
          dataSource={roles ?? []}
          pagination={false}
          columns={[
            {
              title: t("admin.ro.col.name"),
              width: 220,
              render: (_, role) => {
                const duties = dutiesFor(role.capabilities);
                return (
                  <Flex vertical gap={4}>
                    <Typography.Text strong>{role.name}</Typography.Text>
                    <Space size={4} wrap>
                      {duties.map((d) => (
                        <Tag key={d} color={DUTY_TAG[d].color} style={{ fontSize: 11 }}>
                          {t(DUTY_TAG[d].key)}
                        </Tag>
                      ))}
                    </Space>
                  </Flex>
                );
              },
            },
            {
              title: t("admin.ro.col.capabilities"),
              render: (_, role) => (
                <Flex gap={4} wrap="wrap">
                  {role.capabilities.map((capability) => (
                    <Tag key={capability}>
                      {CAPABILITY_LABELS[capability as keyof typeof CAPABILITY_LABELS] !== undefined
                        ? t(CAPABILITY_LABELS[capability as keyof typeof CAPABILITY_LABELS])
                        : capability}
                    </Tag>
                  ))}
                </Flex>
              ),
            },
            {
              title: t("admin.ro.col.basedOn"),
              dataIndex: "basedOn",
              width: 130,
              render: (val: string) => val || "—",
            },
            { title: t("admin.ro.col.createdBy"), dataIndex: "createdBy", width: 140 },
            {
              title: "",
              width: 165,
              align: "right",
              render: (_, role) => (
                <Flex gap={8} justify="flex-end">
                  <Button size="small" onClick={() => openEdit(role)}>
                    {t("admin.ro.edit")}
                  </Button>
                  <Popconfirm
                    title={t("admin.ro.delete.confirm")}
                    onConfirm={() =>
                      void work(() => api.eeDeleteRole(role.id), "admin.ro.done.deleted")
                    }
                  >
                    <Button size="small" danger>
                      {t("admin.ro.delete")}
                    </Button>
                  </Popconfirm>
                </Flex>
              ),
            },
          ]}
        />
      </SurfaceCard>

      {/* Role Grants & Temporary Privilege Elevation */}
      <SurfaceCard
        title={t("admin.ro.grants.title")}
        extra={
          <Button
            type="primary"
            size="small"
            disabled={(roles ?? []).length === 0}
            onClick={() => {
              grantForm.setFieldsValue({ duration: "permanent" });
              setGranting(true);
            }}
          >
            {t("admin.ro.grant.new")}
          </Button>
        }
        noPadding
      >
        <Table<EeRoleGrant>
          scroll={{ x: "max-content" }}
          rowKey="id"
          dataSource={grants}
          pagination={{ pageSize: 15, hideOnSinglePage: true }}
          columns={[
            {
              title: t("admin.ro.col.member"),
              render: (_, grant) => (
                <Flex align="center" gap={8}>
                  <UserAvatar name={grant.login} login={grant.login} size={26} />
                  <Typography.Text strong>@{grant.login}</Typography.Text>
                </Flex>
              ),
            },
            {
              title: t("admin.ro.col.role"),
              render: (_, grant) => <Tag color="blue">{grant.roleName}</Tag>,
            },
            {
              title: t("admin.ro.col.expires"),
              width: 195,
              render: (_, grant) => when(grant.expiresAt),
            },
            { title: t("admin.ro.col.grantedBy"), dataIndex: "grantedBy", width: 140 },
            { title: t("admin.ro.col.note"), dataIndex: "note" },
            {
              title: t("admin.ro.col.status"),
              width: 110,
              render: (_, grant) =>
                grant.revokedAt !== null ? (
                  <Tag>{t("admin.ro.revoked")}</Tag>
                ) : grant.active ? (
                  <Tag color="green">{t("admin.ro.active")}</Tag>
                ) : (
                  <Tag color="orange">{t("admin.ro.expired")}</Tag>
                ),
            },
            {
              title: "",
              width: 110,
              align: "right",
              render: (_, grant) =>
                grant.revokedAt === null && grant.active ? (
                  <Popconfirm
                    title={t("admin.ro.revoke.confirm")}
                    onConfirm={() =>
                      void work(() => api.eeRevokeGrant(grant.id), "admin.ro.done.revoked")
                    }
                  >
                    <Button size="small" danger>
                      {t("admin.ro.revoke")}
                    </Button>
                  </Popconfirm>
                ) : null,
            },
          ]}
        />
      </SurfaceCard>

      {/* Edit / Create Role Modal */}
      <Modal
        title={editing === "new" ? t("admin.ro.new") : t("admin.ro.edit")}
        open={editing !== undefined}
        onCancel={() => setEditing(undefined)}
        onOk={() => roleForm.submit()}
        width={560}
        destroyOnHidden
      >
        <Form form={roleForm} layout="vertical" onFinish={saveRole}>
          <Form.Item
            name="name"
            label={t("admin.ro.form.name")}
            rules={[{ required: true, max: 64 }]}
          >
            <Input />
          </Form.Item>
          {editing === "new" && (
            <Form.Item name="basedOn" label={t("admin.ro.form.basedOn")}>
              <Select
                allowClear
                options={[
                  { value: "member", label: t("admin.me.member") },
                  { value: "admin", label: t("admin.me.admin") },
                  ...(roles ?? []).map((role) => ({ value: role.name, label: role.name })),
                ]}
              />
            </Form.Item>
          )}
          <Form.Item name="capabilities" label={t("admin.ro.form.capabilities")}>
            <Checkbox.Group style={{ width: "100%" }}>
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                  gap: 8,
                }}
              >
                {CAPABILITIES.map((capability) => (
                  <Checkbox key={capability} value={capability}>
                    {t(CAPABILITY_LABELS[capability])}
                  </Checkbox>
                ))}
              </div>
            </Checkbox.Group>
          </Form.Item>
        </Form>
      </Modal>

      {/* Grant Role / Temporary Elevation Modal */}
      <Modal
        title={t("admin.ro.grant.new")}
        open={granting}
        onCancel={() => setGranting(false)}
        onOk={() => grantForm.submit()}
        destroyOnHidden
      >
        <Form
          form={grantForm}
          layout="vertical"
          initialValues={{ duration: "permanent" }}
          onFinish={saveGrant}
        >
          <Form.Item name="user" label={t("admin.ro.form.member")} rules={[{ required: true }]}>
            <Select
              showSearch
              optionFilterProp="label"
              options={people.map((member) => ({
                value: member.id,
                label: `${member.name} (@${member.login})`,
              }))}
            />
          </Form.Item>
          <Form.Item name="roleId" label={t("admin.ro.form.role")} rules={[{ required: true }]}>
            <Select options={(roles ?? []).map((role) => ({ value: role.id, label: role.name }))} />
          </Form.Item>
          <Form.Item name="duration" label={t("admin.ro.form.expires")}>
            <Radio.Group buttonStyle="solid">
              <Radio.Button value="permanent">{t("admin.ro.quickExpiry.permanent")}</Radio.Button>
              <Radio.Button value="2h">{t("admin.ro.quickExpiry.2h")}</Radio.Button>
              <Radio.Button value="24h">{t("admin.ro.quickExpiry.24h")}</Radio.Button>
              <Radio.Button value="7d">{t("admin.ro.quickExpiry.7d")}</Radio.Button>
              <Radio.Button value="custom">Custom</Radio.Button>
            </Radio.Group>
          </Form.Item>
          {durationChoice === "custom" && (
            <Form.Item name="expires" rules={[{ required: true }]}>
              <DatePicker showTime minDate={dayjs()} style={{ width: "100%" }} />
            </Form.Item>
          )}
          <Form.Item name="note" label={t("admin.ro.form.note")}>
            <Input maxLength={200} />
          </Form.Item>
        </Form>
      </Modal>
    </Flex>
  );
}
