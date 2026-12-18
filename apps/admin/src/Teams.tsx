import type { Gate, Member, PolicyVersion, SessionUser } from "@kaelvik/protocol";
import {
  App,
  Button,
  Drawer,
  Empty,
  Flex,
  Form,
  Input,
  InputNumber,
  Modal,
  Select,
  Table,
  Tag,
  Typography,
} from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "./api.js";
import { locale, t } from "./i18n.js";
import { Icon } from "./icons.js";
import { KpiCard, PageHeader, SurfaceCard, UserAvatar } from "./ui.js";

interface TeamEntry {
  name: string;
  members: Member[];
  dailyTokens?: number;
  standards?: string;
  checks?: Gate[];
}

export function Teams({ me }: { me: SessionUser }) {
  const { message } = App.useApp();
  const [members, setMembers] = useState<Member[]>();
  const [latestPolicy, setLatestPolicy] = useState<PolicyVersion | null>(null);
  const canManagePolicy = me.capabilities.includes("policy.manage");

  // Modals & Drawers
  const [creating, setCreating] = useState(false);
  const [rosterTeam, setRosterTeam] = useState<string>();
  const [policyTeam, setPolicyTeam] = useState<string>();
  const [savingPolicy, setSavingPolicy] = useState(false);

  const [newForm] = Form.useForm<{
    name: string;
    dailyTokens?: number;
    standards?: string;
    initialMembers?: string[];
  }>();
  const [policyForm] = Form.useForm<{ dailyTokens?: number; standards?: string }>();

  const load = useCallback(async () => {
    const [dir, versions] = await Promise.all([
      api.members(),
      canManagePolicy ? api.policyVersions().catch(() => []) : Promise.resolve([]),
    ]);
    setMembers(dir.members);
    setLatestPolicy(versions[0] ?? null);
  }, [canManagePolicy]);

  useEffect(() => {
    void load();
  }, [load]);

  const teams = useMemo<TeamEntry[]>(() => {
    const map = new Map<string, TeamEntry>();
    const deptRules = latestPolicy?.departments ?? {};
    for (const [name, rule] of Object.entries(deptRules)) {
      map.set(name, {
        name,
        members: [],
        ...(rule.dailyTokens !== undefined ? { dailyTokens: rule.dailyTokens } : {}),
        ...(rule.standards !== undefined ? { standards: rule.standards } : {}),
        ...(rule.checks !== undefined ? { checks: rule.checks } : {}),
      });
    }
    for (const member of members ?? []) {
      const dept = (member.department ?? "").trim();
      if (dept === "") continue;
      const existing = map.get(dept);
      if (existing !== undefined) {
        existing.members.push(member);
      } else {
        map.set(dept, { name: dept, members: [member] });
      }
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [members, latestPolicy]);

  const unassigned = useMemo(
    () => (members ?? []).filter((m) => m.status === "active" && !(m.department ?? "").trim()),
    [members],
  );

  const saveDepartmentRule = async (
    teamName: string,
    patch: { dailyTokens?: number; standards?: string },
  ) => {
    if (!canManagePolicy) return;
    const base = latestPolicy;
    const currentDepts = { ...(base?.departments ?? {}) };
    const prev = currentDepts[teamName] ?? {};
    const nextRule: { standards?: string; dailyTokens?: number; checks?: Gate[] } = {
      ...(prev.checks !== undefined && prev.checks.length > 0 ? { checks: prev.checks } : {}),
      ...(patch.standards !== undefined && patch.standards.trim() !== ""
        ? { standards: patch.standards.trim() }
        : {}),
      ...(patch.dailyTokens !== undefined && patch.dailyTokens > 0
        ? { dailyTokens: Math.floor(patch.dailyTokens) }
        : {}),
    };
    currentDepts[teamName] = nextRule;
    await api.publishPolicy(
      {
        procedures: base?.procedures ?? [],
        ...(base?.network !== undefined ? { network: base.network } : {}),
        gates: base?.gates ?? [],
        ...(base?.checks !== undefined && base.checks.length > 0 ? { checks: base.checks } : {}),
        standards: base?.standards ?? "",
        mcpServers: base?.mcpServers ?? [],
        hooks: base?.hooks ?? [],
        projects: (base?.projects ?? {}) as Record<string, object>,
        departments: currentDepts,
        extensions: base?.extensions ?? {},
        ...(base?.permissions !== undefined ? { permissions: base.permissions } : {}),
        ...(base?.requireBoundDevices === true ? { requireBoundDevices: true } : {}),
        ...(base?.recordSessions === true ? { recordSessions: true } : {}),
        ...(base?.dlp !== undefined ? { dlp: base.dlp } : {}),
      },
      base?.version ?? 0,
    );
  };

  const assignMember = async (memberId: string, department: string) => {
    try {
      await api.updateMember(memberId, { department });
      message.success(t("admin.me.departmentSaved"));
      await load();
    } catch (error) {
      message.error((error as Error).message);
    }
  };

  const activeTeam = teams.find((item) => item.name === rosterTeam);
  const editingTeam = teams.find((item) => item.name === policyTeam);

  const assignedTotal = teams.reduce((sum, team) => sum + team.members.length, 0);
  const governedCount = teams.filter(
    (team) =>
      (team.dailyTokens ?? 0) > 0 || (team.standards !== undefined && team.standards.trim() !== ""),
  ).length;

  return (
    <Flex vertical gap={20}>
      <PageHeader
        icon="teams"
        title={t("admin.tm.title")}
        subtitle={t("admin.tm.subtitle")}
        actions={
          <Button
            type="primary"
            icon={<Icon name="plus" size={14} />}
            onClick={() => {
              newForm.resetFields();
              setCreating(true);
            }}
          >
            {t("admin.tm.new")}
          </Button>
        }
      />

      <div className="adm-kpi-grid">
        <KpiCard label={t("admin.nav.teams")} value={teams.length} icon="teams" />
        <KpiCard label={t("admin.me.kpi.total")} value={assignedTotal} icon="members" />
        <KpiCard label={t("admin.tm.unassigned")} value={unassigned.length} icon="user" />
        <KpiCard label={t("admin.tm.standardsSet")} value={governedCount} icon="procedures" />
      </div>

      {teams.length === 0 ? (
        <SurfaceCard>
          <Empty description={t("admin.tm.empty")} />
        </SurfaceCard>
      ) : (
        <div className="adm-team-grid">
          {teams.map((team) => (
            <SurfaceCard
              key={team.name}
              title={
                <Flex align="center" gap={8}>
                  <Icon name="teams" size={16} style={{ color: "var(--adm-primary)" }} />
                  <span>{team.name}</span>
                </Flex>
              }
              extra={
                <Tag color="blue">{t("admin.tm.membersCount", { count: team.members.length })}</Tag>
              }
            >
              <Flex vertical gap={12}>
                <Flex justify="space-between" align="center">
                  <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                    {t("admin.tm.quota")}
                  </Typography.Text>
                  {(team.dailyTokens ?? 0) > 0 ? (
                    <Tag color="geekblue">
                      {(team.dailyTokens ?? 0).toLocaleString(locale)} tokens / d
                    </Tag>
                  ) : (
                    <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                      {t("admin.tm.quotaUnlimited")}
                    </Typography.Text>
                  )}
                </Flex>

                <Flex justify="space-between" align="center">
                  <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                    {t("admin.nav.procedures")}
                  </Typography.Text>
                  {team.standards !== undefined && team.standards.trim() !== "" ? (
                    <Tag color="green">{t("admin.tm.standardsSet")}</Tag>
                  ) : (
                    <Tag>{t("admin.tm.standardsEmpty")}</Tag>
                  )}
                </Flex>

                {team.members.length > 0 && (
                  <Flex gap={6} wrap="wrap" style={{ paddingTop: 4 }}>
                    {team.members.slice(0, 8).map((member) => (
                      <Flex
                        key={member.id}
                        align="center"
                        gap={6}
                        style={{
                          padding: "3px 8px 3px 4px",
                          borderRadius: 999,
                          background: "var(--adm-surface-subtle)",
                          border: "1px solid var(--adm-border)",
                          fontSize: 12,
                        }}
                      >
                        <UserAvatar name={member.name} login={member.login} size={20} />
                        <span>{member.name}</span>
                      </Flex>
                    ))}
                    {team.members.length > 8 && <Tag>+{team.members.length - 8}</Tag>}
                  </Flex>
                )}

                <Flex
                  justify="flex-end"
                  gap={8}
                  style={{
                    paddingTop: 12,
                    marginTop: 2,
                    borderTop: "1px solid var(--adm-border)",
                  }}
                >
                  <Button size="small" onClick={() => setRosterTeam(team.name)}>
                    {t("admin.tm.manageMembers")}
                  </Button>
                  {canManagePolicy && (
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      onClick={() => {
                        policyForm.setFieldsValue({
                          dailyTokens: team.dailyTokens ?? 0,
                          standards: team.standards ?? "",
                        });
                        setPolicyTeam(team.name);
                      }}
                    >
                      {t("admin.tm.editPolicy")}
                    </Button>
                  )}
                </Flex>
              </Flex>
            </SurfaceCard>
          ))}
        </div>
      )}

      {unassigned.length > 0 && (
        <SurfaceCard
          title={t("admin.tm.unassigned")}
          subtitle={`${unassigned.length} ${t("admin.me.member")}`}
          noPadding
        >
          <Table<Member>
            scroll={{ x: "max-content" }}
            rowKey="id"
            size="small"
            dataSource={unassigned}
            pagination={{ pageSize: 10, hideOnSinglePage: true }}
            columns={[
              {
                title: t("admin.me.account"),
                render: (_, m) => (
                  <Flex align="center" gap={8}>
                    <UserAvatar name={m.name} login={m.login} size={26} />
                    <span>{m.name}</span>
                    <Typography.Text type="secondary">@{m.login}</Typography.Text>
                  </Flex>
                ),
              },
              {
                title: t("admin.nav.teams"),
                width: 240,
                render: (_, m) => (
                  <Select
                    size="small"
                    placeholder={t("admin.tm.nameLabel")}
                    style={{ width: 210 }}
                    options={teams.map((tm) => ({ value: tm.name, label: tm.name }))}
                    onChange={(teamName: string) => void assignMember(m.id, teamName)}
                  />
                ),
              },
            ]}
          />
        </SurfaceCard>
      )}

      {/* Create Team Modal */}
      <Modal
        open={creating}
        title={t("admin.tm.new")}
        confirmLoading={savingPolicy}
        onCancel={() => setCreating(false)}
        onOk={() => newForm.submit()}
        destroyOnHidden
      >
        <Form
          form={newForm}
          layout="vertical"
          onFinish={async (values) => {
            const name = values.name.trim();
            if (name === "") return;
            setSavingPolicy(true);
            try {
              for (const userId of values.initialMembers ?? []) {
                await api.updateMember(userId, { department: name });
              }
              if (
                canManagePolicy &&
                ((values.dailyTokens ?? 0) > 0 ||
                  (values.standards !== undefined && values.standards.trim() !== "") ||
                  (values.initialMembers ?? []).length === 0)
              ) {
                await saveDepartmentRule(name, {
                  dailyTokens: values.dailyTokens ?? 0,
                  standards: values.standards ?? "",
                });
              }
              message.success(t("admin.tm.policySaved"));
              setCreating(false);
              await load();
            } catch (error) {
              message.error((error as Error).message);
            } finally {
              setSavingPolicy(false);
            }
          }}
        >
          <Form.Item name="name" label={t("admin.tm.nameLabel")} rules={[{ required: true }]}>
            <Input placeholder={t("admin.tm.namePh")} maxLength={80} />
          </Form.Item>
          <Form.Item name="initialMembers" label={t("admin.tm.manageMembers")}>
            <Select
              mode="multiple"
              allowClear
              placeholder={t("admin.tm.addMemberPh")}
              options={(members ?? [])
                .filter((m) => m.status === "active")
                .map((m) => ({
                  value: m.id,
                  label: `${m.name} (@${m.login})`,
                }))}
            />
          </Form.Item>
          {canManagePolicy && (
            <>
              <Form.Item name="dailyTokens" label={t("admin.tm.quota")}>
                <InputNumber
                  min={0}
                  step={100_000}
                  style={{ width: "100%" }}
                  placeholder="0 = unlimited"
                />
              </Form.Item>
              <Form.Item name="standards" label={t("admin.tm.standards")}>
                <Input.TextArea rows={4} />
              </Form.Item>
            </>
          )}
        </Form>
      </Modal>

      {/* Team Roster Drawer */}
      <Drawer
        open={rosterTeam !== undefined}
        onClose={() => setRosterTeam(undefined)}
        title={rosterTeam === undefined ? "" : `${rosterTeam} · ${t("admin.tm.manageMembers")}`}
        width={460}
      >
        {rosterTeam !== undefined && (
          <Flex vertical gap={16}>
            <Select
              showSearch
              optionFilterProp="label"
              value={null}
              placeholder={t("admin.tm.addMemberPh")}
              style={{ width: "100%" }}
              options={(members ?? [])
                .filter((m) => m.status === "active" && (m.department ?? "") !== rosterTeam)
                .map((m) => ({
                  value: m.id,
                  label: `${m.name} (@${m.login})${m.department ? ` · ${m.department}` : ""}`,
                }))}
              onChange={(userId: string | null) => {
                if (userId !== null) void assignMember(userId, rosterTeam);
              }}
            />
            <Table<Member>
              scroll={{ x: "max-content" }}
              rowKey="id"
              size="small"
              pagination={false}
              dataSource={activeTeam?.members ?? []}
              columns={[
                {
                  title: t("admin.me.account"),
                  render: (_, m) => (
                    <Flex align="center" gap={8}>
                      <UserAvatar name={m.name} login={m.login} size={26} />
                      <div>
                        <div>{m.name}</div>
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          @{m.login}
                        </Typography.Text>
                      </div>
                    </Flex>
                  ),
                },
                {
                  title: "",
                  width: 90,
                  align: "right",
                  render: (_, m) => (
                    <Button size="small" onClick={() => void assignMember(m.id, "")}>
                      {t("admin.tm.removeFromTeam")}
                    </Button>
                  ),
                },
              ]}
            />
          </Flex>
        )}
      </Drawer>

      {/* Edit Team Quota & Standards Modal */}
      <Modal
        open={editingTeam !== undefined}
        title={editingTeam === undefined ? "" : `${editingTeam.name} · ${t("admin.tm.editPolicy")}`}
        confirmLoading={savingPolicy}
        onCancel={() => setPolicyTeam(undefined)}
        onOk={() => policyForm.submit()}
        destroyOnHidden
      >
        <Form
          form={policyForm}
          layout="vertical"
          onFinish={async (values) => {
            if (editingTeam === undefined) return;
            setSavingPolicy(true);
            try {
              await saveDepartmentRule(editingTeam.name, values);
              message.success(t("admin.tm.policySaved"));
              setPolicyTeam(undefined);
              await load();
            } catch (error) {
              message.error((error as Error).message);
            } finally {
              setSavingPolicy(false);
            }
          }}
        >
          <Form.Item name="dailyTokens" label={t("admin.tm.quota")}>
            <InputNumber min={0} step={100_000} style={{ width: "100%" }} />
          </Form.Item>
          <Form.Item name="standards" label={t("admin.tm.standards")}>
            <Input.TextArea rows={6} />
          </Form.Item>
        </Form>
      </Modal>
    </Flex>
  );
}
