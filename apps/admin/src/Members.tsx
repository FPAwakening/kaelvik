import type { MessageKey } from "@kaelvik/i18n";
import type { Invitation, Member, OrgDevice, SessionUser } from "@kaelvik/protocol";
import {
  App,
  AutoComplete,
  Badge,
  Button,
  Divider,
  Drawer,
  Flex,
  Form,
  Input,
  Modal,
  Popconfirm,
  Segmented,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiFailure, api } from "./api.js";
import { locale, t } from "./i18n.js";
import { Icon } from "./icons.js";
import {
  generateStrongPassword,
  KpiCard,
  PageHeader,
  SourceTag,
  SurfaceCard,
  UserAvatar,
} from "./ui.js";

const ROLES = [
  { value: "member", label: "admin.me.member" },
  { value: "admin", label: "admin.me.admin" },
] as const satisfies readonly { value: string; label: MessageKey }[];

const REFUSALS: Record<string, MessageKey> = {
  invalid_login: "admin.me.invalidLogin",
  already_member: "admin.me.alreadyMember",
  no_such_member: "admin.me.noMember",
  own_account: "admin.me.ownAccount",
  configured_admin: "admin.me.pinnedAdmin",
  no_such_device: "admin.me.noDevice",
  weak_password: "admin.me.weakPwd",
};

const when = (ms: number | null | undefined) =>
  ms === null || ms === undefined ? t("admin.me.never") : new Date(ms).toLocaleString(locale);

type TabKey = "directory" | "invitations" | "devices";

export function Members({ me }: { me: SessionUser }) {
  const { message } = App.useApp();
  const [members, setMembers] = useState<Member[]>();
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [devices, setDevices] = useState<OrgDevice[]>([]);
  const [tab, setTab] = useState<TabKey>("directory");

  // Search & filters
  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [sourceFilter, setSourceFilter] = useState<string>("all");

  // Modals & drawers
  const [createOpen, setCreateOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [resetPwdValue, setResetPwdValue] = useState("");

  const [createForm] = Form.useForm<{
    login: string;
    name?: string;
    password: string;
    role: Member["role"];
    department?: string;
  }>();
  const [inviteForm] = Form.useForm<{ login: string; role: Member["role"] }>();

  const load = useCallback(async () => {
    const [directory, machines] = await Promise.all([api.members(), api.devices()]);
    setMembers(directory.members);
    setInvitations(directory.invitations);
    setDevices(machines);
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

  const knownTeams = useMemo(() => {
    const names = new Set<string>();
    for (const m of members ?? []) {
      if (m.department !== undefined && m.department !== "") names.add(m.department);
    }
    return [...names].sort();
  }, [members]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (members ?? []).filter((m) => {
      if (roleFilter !== "all" && m.role !== roleFilter) return false;
      if (statusFilter !== "all" && m.status !== statusFilter) return false;
      if (sourceFilter !== "all" && (m.provider ?? "github") !== sourceFilter) return false;
      if (q !== "") {
        const hay = `${m.name} ${m.login} ${m.department ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [members, search, roleFilter, statusFilter, sourceFilter]);

  const selectedMember = useMemo(
    () => (members ?? []).find((m) => m.id === selectedId),
    [members, selectedId],
  );

  const activeCount = (members ?? []).filter((m) => m.status === "active").length;
  const adminCount = (members ?? []).filter(
    (m) => m.status === "active" && m.role === "admin",
  ).length;
  const localCount = (members ?? []).filter((m) => m.provider === "local").length;
  const boundDevices = devices.filter((d) => d.bound === true).length;

  return (
    <Flex vertical gap={20}>
      <PageHeader
        icon="members"
        title={t("admin.me.title")}
        subtitle={t("admin.me.subtitle")}
        actions={
          <>
            <Button onClick={() => setInviteOpen(true)}>{t("admin.me.invite")}</Button>
            <Button
              type="primary"
              icon={<Icon name="plus" size={14} />}
              onClick={() => {
                createForm.setFieldsValue({
                  login: "",
                  name: "",
                  role: "member",
                  department: "",
                  password: generateStrongPassword(),
                });
                setCreateOpen(true);
              }}
            >
              {t("admin.me.createLocal")}
            </Button>
          </>
        }
      />

      <div className="adm-kpi-grid">
        <KpiCard
          label={t("admin.me.kpi.total")}
          value={activeCount}
          sub={`${(members ?? []).length - activeCount} ${t("admin.me.disabled")}`}
          icon="members"
        />
        <KpiCard
          label={t("admin.me.kpi.admins")}
          value={adminCount}
          sub={t("admin.me.admin")}
          icon="shield"
        />
        <KpiCard
          label={t("admin.me.kpi.local")}
          value={localCount}
          sub={t("admin.me.source.local")}
          icon="key"
        />
        <KpiCard
          label={t("admin.me.kpi.boundDevices")}
          value={boundDevices}
          sub={`${devices.length} ${t("admin.me.devices")}`}
          icon="device"
        />
      </div>

      <Flex justify="space-between" align="center" wrap="wrap" gap={12}>
        <Segmented
          value={tab}
          onChange={(val) => setTab(val as TabKey)}
          options={[
            {
              value: "directory",
              label: (
                <Space size={6}>
                  <span>{t("admin.me.tab.directory")}</span>
                  <Badge count={members?.length ?? 0} color="blue" showZero />
                </Space>
              ),
            },
            {
              value: "invitations",
              label: (
                <Space size={6}>
                  <span>{t("admin.me.tab.invitations")}</span>
                  {invitations.length > 0 && <Badge count={invitations.length} color="gold" />}
                </Space>
              ),
            },
            {
              value: "devices",
              label: (
                <Space size={6}>
                  <span>{t("admin.me.tab.devices")}</span>
                  {devices.length > 0 && <Badge count={devices.length} color="cyan" />}
                </Space>
              ),
            },
          ]}
        />
      </Flex>

      {tab === "directory" && (
        <SurfaceCard noPadding>
          <div className="adm-toolbar">
            <Input
              allowClear
              prefix={<Icon name="search" size={14} style={{ color: "var(--adm-ink-faint)" }} />}
              placeholder={t("admin.me.searchPh")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              style={{ width: 280 }}
            />
            <Flex gap={8} wrap="wrap">
              <Select
                value={roleFilter}
                onChange={setRoleFilter}
                style={{ width: 132 }}
                options={[
                  { value: "all", label: t("admin.me.filter.allRoles") },
                  { value: "admin", label: t("admin.me.admin") },
                  { value: "member", label: t("admin.me.member") },
                ]}
              />
              <Select
                value={statusFilter}
                onChange={setStatusFilter}
                style={{ width: 132 }}
                options={[
                  { value: "all", label: t("admin.me.filter.allStatus") },
                  { value: "active", label: t("admin.me.active") },
                  { value: "disabled", label: t("admin.me.disabled") },
                ]}
              />
              <Select
                value={sourceFilter}
                onChange={setSourceFilter}
                style={{ width: 140 }}
                options={[
                  { value: "all", label: t("admin.me.filter.allSources") },
                  { value: "local", label: t("admin.me.source.local") },
                  { value: "github", label: "GitHub" },
                  { value: "oidc", label: "OIDC" },
                  { value: "scim", label: "SCIM" },
                ]}
              />
            </Flex>
          </div>
          <Table<Member>
            scroll={{ x: "max-content" }}
            rowKey="id"
            loading={members === undefined}
            dataSource={filtered}
            pagination={{ pageSize: 20, hideOnSinglePage: true }}
            columns={[
              {
                title: t("admin.me.account"),
                width: 230,
                render: (_, member) => (
                  <Flex align="center" gap={10}>
                    <UserAvatar name={member.name} login={member.login} size={32} />
                    <div style={{ minWidth: 0 }}>
                      <Flex align="center" gap={6} wrap="nowrap">
                        <Typography.Text strong style={{ whiteSpace: "nowrap" }}>
                          {member.name}
                        </Typography.Text>
                        {member.id === me.id && <Tag color="processing">{t("admin.me.me")}</Tag>}
                        {member.pinned && (
                          <Tag title={t("admin.me.pinnedNote")}>{t("admin.me.pinned")}</Tag>
                        )}
                      </Flex>
                      <Typography.Text
                        type="secondary"
                        style={{
                          fontSize: 12,
                          fontFamily: "var(--adm-mono)",
                          whiteSpace: "nowrap",
                        }}
                      >
                        @{member.login}
                      </Typography.Text>
                    </div>
                  </Flex>
                ),
              },
              {
                title: t("admin.me.source"),
                width: 120,
                render: (_, member) => <SourceTag provider={member.provider} />,
              },
              {
                title: t("admin.rv.col.role"),
                width: 150,
                render: (_, member) =>
                  member.pinned || member.id === me.id ? (
                    <Tag color={member.role === "admin" ? "geekblue" : "default"}>
                      {t(member.role === "admin" ? "admin.me.admin" : "admin.me.member")}
                    </Tag>
                  ) : (
                    <Select
                      size="small"
                      value={member.role}
                      options={ROLES.map((role) => ({
                        value: role.value,
                        label: t(role.label),
                      }))}
                      style={{ width: 118 }}
                      onChange={(role) =>
                        void change(
                          () => api.updateMember(member.id, { role }),
                          "admin.me.roleSaved",
                        )
                      }
                    />
                  ),
              },
              {
                title: t("admin.me.department"),
                width: 160,
                render: (_, member) =>
                  member.department !== undefined && member.department !== "" ? (
                    <Tag color="cyan">{member.department}</Tag>
                  ) : (
                    <Typography.Text type="secondary">—</Typography.Text>
                  ),
              },
              {
                title: t("admin.me.imCol"),
                width: 170,
                render: (_, member) => {
                  const channels = [
                    member.feishuOpenId ? t("admin.me.feishu") : null,
                    member.wecomUserId ? t("admin.me.wecom") : null,
                    member.dingtalkUserId ? t("admin.me.dingtalk") : null,
                  ].filter((x): x is string => x !== null);
                  return channels.length === 0 ? (
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t("admin.me.imNone")}
                    </Typography.Text>
                  ) : (
                    <Space size={4} wrap>
                      {channels.map((ch) => (
                        <Tag key={ch} color="blue">
                          {ch}
                        </Tag>
                      ))}
                    </Space>
                  );
                },
              },
              {
                title: t("admin.rv.col.status"),
                width: 105,
                render: (_, member) =>
                  member.status === "active" ? (
                    <Tag color="green">{t("admin.me.active")}</Tag>
                  ) : (
                    <Tag color="red">{t("admin.me.disabled")}</Tag>
                  ),
              },
              {
                title: t("admin.me.lastLogin"),
                width: 165,
                render: (_, member) => (
                  <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                    {when(member.lastLoginAt)}
                  </Typography.Text>
                ),
              },
              {
                title: t("admin.rv.col.actions"),
                width: 110,
                align: "right",
                render: (_, member) => (
                  <Button
                    size="small"
                    onClick={() => {
                      setResetPwdValue("");
                      setSelectedId(member.id);
                    }}
                  >
                    {t("admin.me.manage")}
                  </Button>
                ),
              },
            ]}
          />
        </SurfaceCard>
      )}

      {tab === "invitations" && (
        <SurfaceCard
          title={t("admin.me.inviteTitle")}
          subtitle={t("admin.me.inviteNote")}
          extra={
            <Button type="primary" size="small" onClick={() => setInviteOpen(true)}>
              {t("admin.me.invite")}
            </Button>
          }
          noPadding
        >
          <Table<Invitation>
            scroll={{ x: "max-content" }}
            rowKey="login"
            dataSource={invitations}
            pagination={false}
            locale={{ emptyText: t("admin.me.inviteEmpty") }}
            columns={[
              {
                title: t("admin.me.loginCol"),
                dataIndex: "login",
                render: (login: string) => (
                  <Typography.Text code style={{ fontFamily: "var(--adm-mono)" }}>
                    @{login}
                  </Typography.Text>
                ),
              },
              {
                title: t("admin.rv.col.role"),
                width: 160,
                render: (_, inv) => (
                  <Tag color={inv.role === "admin" ? "geekblue" : "default"}>
                    {t(inv.role === "admin" ? "admin.me.admin" : "admin.me.member")}
                  </Tag>
                ),
              },
              { title: t("admin.me.invitedBy"), width: 180, dataIndex: "invitedBy" },
              {
                title: t("admin.me.when"),
                width: 190,
                render: (_, inv) => when(inv.createdAt),
              },
              {
                title: t("admin.rv.col.actions"),
                width: 110,
                align: "right",
                render: (_, inv) => (
                  <Button
                    size="small"
                    danger
                    onClick={() => void change(() => api.uninvite(inv.login), "admin.me.withdrawn")}
                  >
                    {t("admin.me.withdraw")}
                  </Button>
                ),
              },
            ]}
          />
        </SurfaceCard>
      )}

      {tab === "devices" && (
        <SurfaceCard title={t("admin.me.devices")} subtitle={t("admin.me.devicesNote")} noPadding>
          <Table<OrgDevice>
            scroll={{ x: "max-content" }}
            rowKey="id"
            dataSource={devices}
            pagination={false}
            locale={{ emptyText: t("admin.me.deviceEmpty") }}
            columns={[
              { title: t("admin.me.device"), dataIndex: "name" },
              {
                title: t("admin.me.bound"),
                width: 130,
                render: (_, device) =>
                  device.bound === true ? (
                    <Tag color="green">{t("admin.me.verified")}</Tag>
                  ) : (
                    <Tag color="orange">{t("admin.me.unverified")}</Tag>
                  ),
              },
              { title: t("admin.me.user"), width: 170, dataIndex: "login" },
              {
                title: t("admin.me.lastLogin"),
                width: 190,
                render: (_, device) => when(device.lastSeenAt),
              },
              {
                title: t("admin.rv.col.actions"),
                width: 110,
                align: "right",
                render: (_, device) => (
                  <Popconfirm
                    title={t("admin.me.revokeAsk", { name: device.name })}
                    description={t("admin.me.revokeSub")}
                    onConfirm={() =>
                      void change(() => api.revokeDevice(device.id), "admin.me.revoked")
                    }
                  >
                    <Button size="small" danger>
                      {t("admin.me.revoke")}
                    </Button>
                  </Popconfirm>
                ),
              },
            ]}
          />
        </SurfaceCard>
      )}

      {/* Create Local Account Modal */}
      <Modal
        open={createOpen}
        title={t("admin.me.createLocal")}
        onCancel={() => setCreateOpen(false)}
        onOk={() => createForm.submit()}
        destroyOnHidden
      >
        <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
          {t("admin.me.createLocalSub")}
        </Typography.Paragraph>
        <Form
          form={createForm}
          layout="vertical"
          onFinish={async (values) => {
            const ok = await change(
              () =>
                api.createAccount({
                  login: values.login,
                  ...(values.name ? { name: values.name } : {}),
                  password: values.password,
                  role: values.role,
                  ...(values.department ? { department: values.department } : {}),
                }),
              "admin.me.accountCreated",
            );
            if (ok) setCreateOpen(false);
          }}
        >
          <Flex gap={12}>
            <Form.Item
              name="login"
              label={t("admin.signin.loginLabel")}
              style={{ flex: 1 }}
              rules={[{ required: true, message: t("admin.me.loginRequired") }]}
            >
              <Input placeholder="zhangsan" autoComplete="off" />
            </Form.Item>
            <Form.Item name="name" label={t("admin.me.displayName")} style={{ flex: 1 }}>
              <Input placeholder={t("admin.me.displayNamePh")} />
            </Form.Item>
          </Flex>
          <Flex gap={12}>
            <Form.Item name="role" label={t("admin.rv.col.role")} style={{ width: 160 }}>
              <Select options={ROLES.map((r) => ({ value: r.value, label: t(r.label) }))} />
            </Form.Item>
            <Form.Item name="department" label={t("admin.me.department")} style={{ flex: 1 }}>
              <AutoComplete
                options={knownTeams.map((team) => ({ value: team }))}
                placeholder={t("admin.me.departmentPh")}
              />
            </Form.Item>
          </Flex>
          <Form.Item
            name="password"
            label={
              <Flex justify="space-between" align="center" style={{ width: "100%" }}>
                <span>{t("admin.me.initPwd")}</span>
                <Button
                  type="link"
                  size="small"
                  style={{ padding: 0, height: "auto" }}
                  onClick={() => createForm.setFieldValue("password", generateStrongPassword())}
                >
                  {t("admin.me.genPwd")}
                </Button>
              </Flex>
            }
            rules={[{ required: true, min: 8, message: t("admin.me.weakPwd") }]}
          >
            <Input.Search
              readOnly={false}
              enterButton="Copy"
              onSearch={(val) => {
                if (val) {
                  void navigator.clipboard.writeText(val);
                  message.success("Copied");
                }
              }}
            />
          </Form.Item>
        </Form>
      </Modal>

      {/* Invite SSO Member Modal */}
      <Modal
        open={inviteOpen}
        title={t("admin.me.inviteTitle")}
        onCancel={() => setInviteOpen(false)}
        onOk={() => inviteForm.submit()}
        destroyOnHidden
      >
        <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
          {t("admin.me.inviteNote")}
        </Typography.Paragraph>
        <Form
          form={inviteForm}
          layout="vertical"
          initialValues={{ role: "member" }}
          onFinish={async ({ login, role }) => {
            const ok = await change(() => api.invite(login, role), "admin.me.invited");
            if (ok) {
              inviteForm.resetFields(["login"]);
              setInviteOpen(false);
            }
          }}
        >
          <Form.Item
            name="login"
            label={t("admin.me.loginCol")}
            rules={[{ required: true, message: t("admin.me.loginRequired") }]}
          >
            <Input placeholder={t("admin.me.loginPh")} />
          </Form.Item>
          <Form.Item name="role" label={t("admin.rv.col.role")}>
            <Select options={ROLES.map((r) => ({ value: r.value, label: t(r.label) }))} />
          </Form.Item>
        </Form>
      </Modal>

      {/* Account Detail, IM Bindings & Password Reset Drawer */}
      <Drawer
        open={selectedMember !== undefined}
        onClose={() => setSelectedId(undefined)}
        title={t("admin.me.drawerTitle")}
        width={440}
        destroyOnHidden
      >
        {selectedMember !== undefined && (
          <Flex vertical gap={18}>
            <Flex align="center" gap={12}>
              <UserAvatar name={selectedMember.name} login={selectedMember.login} size={42} />
              <div>
                <div style={{ fontSize: 16, fontWeight: 700 }}>{selectedMember.name}</div>
                <Space size={6}>
                  <Typography.Text type="secondary" style={{ fontFamily: "var(--adm-mono)" }}>
                    @{selectedMember.login}
                  </Typography.Text>
                  <SourceTag provider={selectedMember.provider} />
                </Space>
              </div>
            </Flex>

            <Divider style={{ margin: "2px 0" }} />

            <div>
              <Typography.Text strong>{t("admin.me.displayName")}</Typography.Text>
              <Input
                style={{ marginTop: 6 }}
                defaultValue={selectedMember.name}
                onBlur={(e) => {
                  const val = e.target.value.trim();
                  if (val === "" || val === selectedMember.name) return;
                  void change(
                    () => api.updateMember(selectedMember.id, { name: val }),
                    "admin.me.nameSaved",
                  );
                }}
              />
            </div>

            <div>
              <Typography.Text strong>{t("admin.me.department")}</Typography.Text>
              <Input
                style={{ marginTop: 6 }}
                placeholder={t("admin.me.departmentPh")}
                defaultValue={selectedMember.department ?? ""}
                onBlur={(e) => {
                  const val = e.target.value.trim();
                  if (val === (selectedMember.department ?? "")) return;
                  void change(
                    () => api.updateMember(selectedMember.id, { department: val }),
                    "admin.me.departmentSaved",
                  );
                }}
              />
            </div>

            <Divider style={{ margin: "2px 0" }} />
            <Typography.Text strong>{t("admin.me.imCol")}</Typography.Text>

            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {t("admin.me.feishu")}
              </Typography.Text>
              <Input
                style={{ marginTop: 4 }}
                placeholder={t("admin.me.feishuPh")}
                defaultValue={selectedMember.feishuOpenId ?? ""}
                onBlur={(e) => {
                  const val = e.target.value.trim();
                  if (val === (selectedMember.feishuOpenId ?? "")) return;
                  void change(
                    () =>
                      api.updateMember(selectedMember.id, {
                        feishuOpenId: val === "" ? null : val,
                      }),
                    "admin.me.feishuSaved",
                  );
                }}
              />
            </div>

            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {t("admin.me.wecom")}
              </Typography.Text>
              <Input
                style={{ marginTop: 4 }}
                placeholder={t("admin.me.wecomPh")}
                defaultValue={selectedMember.wecomUserId ?? ""}
                onBlur={(e) => {
                  const val = e.target.value.trim();
                  if (val === (selectedMember.wecomUserId ?? "")) return;
                  void change(
                    () =>
                      api.updateMember(selectedMember.id, {
                        wecomUserId: val === "" ? null : val,
                      }),
                    "admin.me.wecomSaved",
                  );
                }}
              />
            </div>

            <div>
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {t("admin.me.dingtalk")}
              </Typography.Text>
              <Input
                style={{ marginTop: 4 }}
                placeholder={t("admin.me.dingtalkPh")}
                defaultValue={selectedMember.dingtalkUserId ?? ""}
                onBlur={(e) => {
                  const val = e.target.value.trim();
                  if (val === (selectedMember.dingtalkUserId ?? "")) return;
                  void change(
                    () =>
                      api.updateMember(selectedMember.id, {
                        dingtalkUserId: val === "" ? null : val,
                      }),
                    "admin.me.dingtalkSaved",
                  );
                }}
              />
            </div>

            {selectedMember.provider === "local" && (
              <>
                <Divider style={{ margin: "2px 0" }} />
                <div>
                  <Flex justify="space-between" align="center">
                    <Typography.Text strong>{t("admin.me.resetPwd")}</Typography.Text>
                    <Button
                      type="link"
                      size="small"
                      style={{ padding: 0 }}
                      onClick={() => setResetPwdValue(generateStrongPassword())}
                    >
                      {t("admin.me.genPwd")}
                    </Button>
                  </Flex>
                  <Typography.Paragraph
                    type="secondary"
                    style={{ fontSize: 12, margin: "4px 0 8px" }}
                  >
                    {t("admin.me.resetPwdNote")}
                  </Typography.Paragraph>
                  <Space.Compact style={{ width: "100%" }}>
                    <Input
                      value={resetPwdValue}
                      onChange={(e) => setResetPwdValue(e.target.value)}
                      placeholder=">= 8 chars"
                    />
                    <Button
                      type="primary"
                      disabled={resetPwdValue.trim().length < 8}
                      onClick={async () => {
                        const ok = await change(
                          () => api.resetMemberPassword(selectedMember.id, resetPwdValue.trim()),
                          "admin.me.pwdResetDone",
                        );
                        if (ok) setResetPwdValue("");
                      }}
                    >
                      {t("admin.me.resetPwd")}
                    </Button>
                  </Space.Compact>
                </div>
              </>
            )}

            {!selectedMember.pinned && selectedMember.id !== me.id && (
              <>
                <Divider style={{ margin: "2px 0" }} />
                <Flex gap={8} wrap="wrap">
                  {selectedMember.status === "active" ? (
                    <>
                      <Popconfirm
                        title={t("admin.me.kickAsk", { login: selectedMember.login })}
                        description={t("admin.me.kickSub")}
                        onConfirm={() =>
                          void change(() => api.signOutMember(selectedMember.id), "admin.me.kicked")
                        }
                      >
                        <Button>{t("admin.me.kick")}</Button>
                      </Popconfirm>
                      <Popconfirm
                        title={t("admin.me.disableAsk", { login: selectedMember.login })}
                        description={t("admin.me.disableSub")}
                        onConfirm={() =>
                          void change(
                            () => api.updateMember(selectedMember.id, { status: "disabled" }),
                            "admin.me.disabledMsg",
                          )
                        }
                      >
                        <Button danger>{t("admin.me.disable")}</Button>
                      </Popconfirm>
                    </>
                  ) : (
                    <Button
                      type="primary"
                      onClick={() =>
                        void change(
                          () => api.updateMember(selectedMember.id, { status: "active" }),
                          "admin.me.restored",
                        )
                      }
                    >
                      {t("admin.me.restore")}
                    </Button>
                  )}
                </Flex>
              </>
            )}
          </Flex>
        )}
      </Drawer>
    </Flex>
  );
}
