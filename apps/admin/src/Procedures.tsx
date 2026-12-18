import type { MessageKey } from "@kaelvik/i18n";
import {
  BUILTIN_RULES,
  EXTENSION_TYPES,
  type ExtensionType,
  type Gate,
  type NetworkPolicy,
  type PolicyVersion,
  type Procedure,
  type ProcedureStep,
  TOOL_NAMES,
} from "@kaelvik/protocol";
import {
  Alert,
  App,
  Button,
  Card,
  Checkbox,
  Drawer,
  Empty,
  Flex,
  Input,
  InputNumber,
  List,
  Modal,
  Popconfirm,
  Radio,
  Select,
  Space,
  Tabs,
  Tag,
  Typography,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import { ApiFailure, api } from "./api.js";
import { canonical, folded, lineDiff } from "./diff.js";
import { locale, t } from "./i18n.js";
import {
  emptyPermissions,
  PermissionsCard,
  type PermissionsDraft,
  permissionsDraft,
  permissionsPolicy,
} from "./Permissions.js";
import {
  type DepartmentDraft,
  type DlpCustomDraft,
  type DlpCustomRule,
  departmentsObject,
  departmentsProblem,
  EXTENSION_LABELS,
  type ExtensionDraft,
  editable,
  extensionDraft,
  extensionPolicy,
  gateProblem,
  HOST_LIKE,
  hookProblem,
  type McpServerDraft,
  NEW_PROJECT,
  NEW_STEP,
  type NetworkDraft,
  networkProblem,
  type OrgHookDraft,
  type ProjectDraft,
  problemWith,
  projectDraftOf,
  projectsObject,
  projectsProblem,
  published,
  regexOk,
  same,
  serverProblem,
  starter,
} from "./policy-draft.js";
import { PageHeader } from "./ui.js";

const TOOLS: Record<(typeof TOOL_NAMES)[number], MessageKey> = {
  file_read: "admin.au.t.file_read",
  file_list: "admin.au.t.file_list",
  file_search: "admin.au.t.file_search",
  file_find: "admin.au.t.file_find",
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
  web_search: "admin.au.t.web_search",
  kb_search: "admin.au.t.kb_search",
  mcp: "admin.au.t.mcp",
  browser: "admin.au.t.browser",
  file_edit: "admin.au.t.file_edit",
  file_delete: "admin.au.t.file_delete",
  file_write: "admin.au.t.file_write",
  shell_run: "admin.au.t.shell_run",
  shell_exec: "admin.au.t.shell_exec",
  shell_type: "admin.au.t.shell_type",
  ask_question: "admin.au.t.ask_question",
};

/**
 * One editable row per gate command — a title, the command, its time limit —
 * shared by the organization's gates, the standards' checks and every
 * layer's own lists.
 */
function GateRows({ rows, onChange }: { rows: Gate[]; onChange: (next: Gate[]) => void }) {
  return (
    <Flex vertical gap={8}>
      {rows.map((gate, at) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a check has no identity other than its position
        <Flex key={at} gap={8} wrap>
          <Input
            value={gate.title}
            placeholder={t("admin.pr.gateName")}
            style={{ width: 180 }}
            onChange={(event) =>
              onChange(
                rows.map((item, index) =>
                  index === at ? { ...item, title: event.target.value } : item,
                ),
              )
            }
          />
          <Input
            value={gate.command}
            placeholder={t("admin.pr.gateCmd")}
            style={{ flex: 1, minWidth: 240 }}
            onChange={(event) =>
              onChange(
                rows.map((item, index) =>
                  index === at ? { ...item, command: event.target.value } : item,
                ),
              )
            }
          />
          <InputNumber
            value={gate.timeoutSeconds ?? 600}
            min={1}
            max={3600}
            addonAfter={t("admin.pr.seconds")}
            style={{ width: 130 }}
            onChange={(seconds) =>
              onChange(
                rows.map((item, index) =>
                  index === at ? { ...item, timeoutSeconds: seconds ?? 600 } : item,
                ),
              )
            }
          />
          <Button danger onClick={() => onChange(rows.filter((_, index) => index !== at))}>
            {t("admin.pr.del")}
          </Button>
        </Flex>
      ))}
      <Button
        type="dashed"
        style={{ alignSelf: "flex-start" }}
        onClick={() => onChange([...rows, { title: "", command: "" }])}
      >
        {t("admin.pr.addGate")}
      </Button>
    </Flex>
  );
}

/**
 * Edits the organization's procedures and publishes them. Nothing reaches
 * desktops until it is published; publishing creates a new version and leaves
 * every earlier one as it was.
 */
/** The policy content of a published version, without who published it and when. */
const policyOf = (entry: PolicyVersion | undefined): object => {
  if (entry === undefined) return {};
  const { version: _version, publishedBy: _by, publishedAt: _at, ...policy } = entry;
  // Fields an older version left out mean "empty", so they don't show up as changes.
  return {
    gates: [],
    standards: "",
    mcpServers: [],
    hooks: [],
    projects: {},
    departments: {},
    extensions: {},
    ...policy,
  };
};

const DIFF_STYLE = {
  same: { color: "#555" },
  added: { color: "#135200", background: "#f6ffed" },
  removed: { color: "#a8071a", background: "#fff1f0" },
} as const;

let dlpRef = 0;

/** A line-by-line comparison of two policies, unchanged runs folded. */
function PolicyDiff({ before, after }: { before: object; after: object }) {
  const lines = folded(lineDiff(canonical(before), canonical(after)));
  if (lines.every((line) => line.kind === "same" || line.kind === "gap")) {
    return <Empty description={t("admin.pr.noChange")} />;
  }
  return (
    <pre
      data-testid="policy-diff"
      style={{
        maxHeight: "60vh",
        overflow: "auto",
        margin: 0,
        padding: 8,
        fontSize: 12,
        lineHeight: 1.6,
        background: "#fafafa",
        border: "1px solid #f0f0f0",
        borderRadius: 6,
      }}
    >
      {lines.map((line, at) =>
        line.kind === "gap" ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity besides position
          <div key={at} style={{ color: "#999", fontStyle: "italic" }}>
            {t("admin.pr.folded", { count: line.count })}
          </div>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: lines have no identity besides position
          <div key={at} style={DIFF_STYLE[line.kind]}>
            {line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  "}
            {line.text}
          </div>
        ),
      )}
    </pre>
  );
}

export function Procedures() {
  const { message, modal } = App.useApp();
  const [versions, setVersions] = useState<PolicyVersion[]>();
  const [draft, setDraft] = useState<Procedure[]>([]);
  /** What the draft started from, to tell whether anything has changed. */
  const [origin, setOrigin] = useState<Procedure[]>([]);
  const [gates, setGates] = useState<Gate[]>([]);
  const [checks, setChecks] = useState<Gate[]>([]);
  const [standards, setStandards] = useState("");
  /** The checks and standards the draft started from. */
  const [originRules, setOriginRules] = useState<{
    gates: Gate[];
    checks: Gate[];
    standards: string;
    mcpServers: McpServerDraft[];
    hooks: OrgHookDraft[];
    projects: ProjectDraft[];
    departments: DepartmentDraft[];
    extensions: ExtensionDraft;
  }>({
    gates: [],
    checks: [],
    standards: "",
    mcpServers: [],
    hooks: [],
    projects: [],
    departments: [],
    extensions: extensionDraft(undefined),
  });
  const [extensions, setExtensions] = useState<ExtensionDraft>(extensionDraft(undefined));
  const [servers, setServers] = useState<McpServerDraft[]>([]);
  const [hooks, setHooks] = useState<OrgHookDraft[]>([]);
  const [projects, setProjects] = useState<ProjectDraft[]>([]);
  const [departments, setDepartments] = useState<DepartmentDraft[]>([]);
  const [network, setNetwork] = useState<NetworkDraft>(editable(undefined));
  const [originNetwork, setOriginNetwork] = useState<NetworkDraft>(editable(undefined));
  /** Whether browser pages face the network rules, per dimension; "enforced" is also what an unset field means. */
  type BrowserPins = {
    agent: "enforced" | "open" | "member";
    human: "enforced" | "open" | "member";
  };
  const [browserNet, setBrowserNet] = useState<BrowserPins>({
    agent: "enforced",
    human: "enforced",
  });
  const [originBrowserNet, setOriginBrowserNet] = useState<BrowserPins>({
    agent: "enforced",
    human: "enforced",
  });
  const [permissions, setPermissions] = useState<PermissionsDraft>(permissionsDraft(undefined));
  const [originPermissions, setOriginPermissions] = useState<PermissionsDraft>(
    permissionsDraft(undefined),
  );
  const [requireDevices, setRequireDevices] = useState(false);
  const [originRequireDevices, setOriginRequireDevices] = useState(false);
  const [recordSessions, setRecordSessions] = useState(false);
  const [originRecordSessions, setOriginRecordSessions] = useState(false);
  /** The org-wide masking rule: "" leaves each member's own setting. */
  const [dlp, setDlp] = useState<
    "" | "off" | "secrets" | "secrets-mapped" | "full" | "full-mapped"
  >("");
  const [originDlp, setOriginDlp] = useState<typeof dlp>("");
  /** The org's rule switches: how personal rules are treated, built-ins turned off, custom patterns. */
  const [dlpCombine, setDlpCombine] = useState<"only" | "merge" | "off">("only");
  const [dlpDisabled, setDlpDisabled] = useState<string[]>([]);
  const [dlpCustom, setDlpCustom] = useState<DlpCustomDraft[]>([]);
  /** Internal hostnames the org-domain rule masks; the org's own list. */
  const [dlpDomains, setDlpDomains] = useState<string[]>([]);
  const [originDlpRules, setOriginDlpRules] = useState<{
    combine: "only" | "merge" | "off";
    disabled: string[];
    custom: DlpCustomDraft[];
    domains: string[];
  }>({ combine: "only", disabled: [], custom: [], domains: [] });
  const [history, setHistory] = useState(false);
  const [publishing, setPublishing] = useState(false);
  /** The two policies being compared, when the comparison is open. */
  const [comparing, setComparing] = useState<{ title: string; before: object; after: object }>();

  const current = versions?.[0];
  const load = useCallback(async () => {
    const list = await api.policyVersions();
    setVersions(list);
    const procedures = list[0]?.procedures ?? [];
    setDraft(procedures);
    setOrigin(procedures);
    setNetwork(editable(list[0]?.network));
    setOriginNetwork(editable(list[0]?.network));
    const browserNetOf = (held: { agent?: string; human?: string } | undefined): BrowserPins => ({
      agent: (held?.agent ?? "enforced") as BrowserPins["agent"],
      human: (held?.human ?? "enforced") as BrowserPins["human"],
    });
    setBrowserNet(browserNetOf(list[0]?.browserNetwork));
    setOriginBrowserNet(browserNetOf(list[0]?.browserNetwork));
    setPermissions(permissionsDraft(list[0]?.permissions));
    setOriginPermissions(permissionsDraft(list[0]?.permissions));
    setGates(list[0]?.gates ?? []);
    setChecks(list[0]?.checks ?? []);
    setStandards(list[0]?.standards ?? "");
    setServers(list[0]?.mcpServers ?? []);
    setHooks((list[0]?.hooks ?? []).map((hook) => ({ ...hook, match: hook.match ?? "" })));
    const projects = Object.entries(list[0]?.projects ?? {}).map(([key, rules]) =>
      projectDraftOf(key, rules),
    );
    setProjects(projects);
    const departments = Object.entries(list[0]?.departments ?? {}).map(([name, rules]) => ({
      name,
      standards: rules.standards ?? "",
      dailyTokens: rules.dailyTokens ?? 0,
      checks: (rules.checks ?? []).map((gate) => ({ ...gate })),
    }));
    setDepartments(departments);
    setExtensions(extensionDraft(list[0]?.extensions));
    setRequireDevices(list[0]?.requireBoundDevices === true);
    setOriginRequireDevices(list[0]?.requireBoundDevices === true);
    setRecordSessions(list[0]?.recordSessions === true);
    setOriginRecordSessions(list[0]?.recordSessions === true);
    const heldDlp = list[0]?.dlp as
      | {
          scope?: string;
          restore?: boolean;
          rules?: {
            combine?: "only" | "merge" | "off";
            disabled?: string[];
            custom?: DlpCustomRule[];
            domains?: string[];
          };
        }
      | undefined;
    const dlpChoice = (
      heldDlp === undefined
        ? ""
        : heldDlp.scope === "off"
          ? "off"
          : `${heldDlp.scope === "secrets" ? "secrets" : "full"}${heldDlp.restore === true ? "-mapped" : ""}`
    ) as typeof dlp;
    setDlp(dlpChoice);
    setOriginDlp(dlpChoice);
    const heldRules = {
      combine: heldDlp?.rules?.combine ?? ("only" as const),
      disabled: heldDlp?.rules?.disabled ?? [],
      domains: [...(heldDlp?.rules?.domains ?? [])],
      custom: (heldDlp?.rules?.custom ?? []).map((rule) => ({
        ref: `r${dlpRef++}`,
        name: rule.name,
        pattern: rule.pattern,
        group: rule.group ?? 0,
        insensitive: rule.insensitive === true,
      })),
    };
    setDlpCombine(heldRules.combine);
    setDlpDisabled([...heldRules.disabled]);
    setDlpCustom(heldRules.custom);
    setDlpDomains(heldRules.domains);
    setOriginDlpRules(heldRules);
    setOriginRules({
      gates: list[0]?.gates ?? [],
      checks: list[0]?.checks ?? [],
      standards: list[0]?.standards ?? "",
      mcpServers: list[0]?.mcpServers ?? [],
      hooks: (list[0]?.hooks ?? []).map((hook) => ({ ...hook, match: hook.match ?? "" })),
      projects,
      departments,
      extensions: extensionDraft(list[0]?.extensions),
    });
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const dirty =
    !same(draft, origin) ||
    !same(published(network), published(originNetwork)) ||
    !same(browserNet, originBrowserNet) ||
    !same(permissions, originPermissions) ||
    !same(
      { gates, checks, standards, mcpServers: servers, hooks, projects, departments, extensions },
      originRules,
    ) ||
    requireDevices !== originRequireDevices ||
    recordSessions !== originRecordSessions ||
    dlp !== originDlp ||
    !same(
      { combine: dlpCombine, disabled: dlpDisabled, custom: dlpCustom, domains: dlpDomains },
      originDlpRules,
    );
  const marketRules = extensionPolicy(extensions);
  const permissionRules = permissionsPolicy(permissions);
  const problem =
    problemWith(draft) ??
    networkProblem(network) ??
    gateProblem(gates) ??
    gateProblem(checks) ??
    serverProblem(servers) ??
    hookProblem(hooks) ??
    projectsProblem(projects) ??
    departmentsProblem(departments) ??
    (typeof permissionRules === "string" ? permissionRules : undefined) ??
    (typeof marketRules === "string" ? marketRules : undefined) ??
    (() => {
      for (const host of dlpDomains) {
        if (!HOST_LIKE.test(host.trim())) return t("admin.pr.dlpDomainBad", { name: host });
      }
      for (const rule of dlpCustom) {
        if (rule.name.trim() === "" || rule.pattern === "") return t("admin.pr.dlpRuleFields");
        try {
          new RegExp(rule.pattern);
        } catch {
          return t("admin.pr.dlpRuleBadPattern", { name: rule.name });
        }
      }
      return undefined;
    })();

  const setProcedure = (index: number, change: Partial<Procedure>) =>
    setDraft((held) => held.map((item, at) => (at === index ? { ...item, ...change } : item)));
  const setProject = (index: number, change: Partial<ProjectDraft>) =>
    setProjects((held) => held.map((item, at) => (at === index ? { ...item, ...change } : item)));
  const setDepartment = (index: number, change: Partial<DepartmentDraft>) =>
    setDepartments((held) =>
      held.map((item, at) => (at === index ? { ...item, ...change } : item)),
    );
  const setStep = (index: number, at: number, change: Partial<ProcedureStep>) =>
    setProcedure(index, {
      steps: (draft[index]?.steps ?? []).map((step, position) =>
        position === at ? { ...step, ...change } : step,
      ),
    });
  const moveStep = (index: number, at: number, by: -1 | 1) => {
    const steps = [...(draft[index]?.steps ?? [])];
    const [moved] = steps.splice(at, 1);
    if (moved === undefined) return;
    steps.splice(at + by, 0, moved);
    setProcedure(index, { steps });
  };

  /** What publishing would send, in the shape of a published version. */
  const payload = () => ({
    procedures: draft,
    ...(published(network) === undefined ? {} : { network: published(network) as NetworkPolicy }),
    // Unwritten pins mean enforced, so the field is only worth publishing when a dimension says otherwise.
    ...(browserNet.agent === "enforced" && browserNet.human === "enforced"
      ? {}
      : { browserNetwork: browserNet }),
    gates,
    ...(checks.length === 0 ? {} : { checks }),
    standards,
    mcpServers: servers.map((server) =>
      // Identity propagation only exists for remote connectors; a local program has no header channel (ADR 0082).
      // Scope only exists for local programs; a remote connector has no process to confine (ADR 0090).
      /^https?:\/\//i.test(server.command.trim())
        ? server
        : {
            name: server.name,
            command: server.command,
            ...(server.dir === undefined || server.dir.trim() === ""
              ? {}
              : { dir: server.dir.trim() }),
            ...(server.network === undefined || server.network.length === 0
              ? {}
              : { network: server.network }),
          },
    ),
    hooks: hooks.map((hook) => ({
      event: hook.event,
      ...(hook.match.trim() === "" ? {} : { match: hook.match.trim() }),
      command: hook.command,
    })),
    projects: projectsObject(projects),
    departments: departmentsObject(departments),
    extensions: typeof marketRules === "string" ? {} : marketRules,
    ...(typeof permissionRules === "string" || emptyPermissions(permissionRules)
      ? {}
      : { permissions: permissionRules }),
    ...(requireDevices ? { requireBoundDevices: true } : {}),
    ...(recordSessions ? { recordSessions: true } : {}),
    ...(dlp === ""
      ? {}
      : {
          dlp: {
            scope: dlp === "off" ? "off" : dlp.startsWith("secrets") ? "secrets" : "full",
            restore: dlp.endsWith("-mapped"),
            // "off" needs no rules; "only" with nothing configured leaves the
            // member's own rules alone — absent is the same as pushing nothing.
            ...(dlp === "off"
              ? {}
              : dlpCombine === "off"
                ? { rules: { combine: "off" } }
                : dlpCombine === "only" &&
                    dlpDisabled.length === 0 &&
                    dlpCustom.length === 0 &&
                    dlpDomains.length === 0
                  ? {}
                  : {
                      rules: {
                        combine: dlpCombine,
                        ...(dlpDisabled.length === 0 ? {} : { disabled: dlpDisabled }),
                        ...(dlpDomains.length === 0
                          ? {}
                          : {
                              domains: dlpDomains.map((host) => host.trim().toLowerCase()),
                            }),
                        ...(dlpCustom.length === 0
                          ? {}
                          : {
                              custom: dlpCustom.map((rule) => ({
                                name: rule.name.trim(),
                                pattern: rule.pattern,
                                ...(rule.group > 0 ? { group: rule.group } : {}),
                                ...(rule.insensitive ? { insensitive: true } : {}),
                              })),
                            }),
                      },
                    }),
          },
        }),
  });

  const publish = async () => {
    setPublishing(true);
    try {
      const { version } = await api.publishPolicy(payload(), current?.version ?? 0);
      message.success(t("admin.pr.published", { version }));
      await load();
    } catch (error) {
      if (error instanceof ApiFailure && error.code === "stale_policy") {
        modal.warning({
          title: t("admin.pr.stale"),
          content: t("admin.pr.staleSub"),
        });
      } else {
        message.error((error as Error).message);
      }
    } finally {
      setPublishing(false);
    }
  };

  if (versions === undefined) return <Card loading />;

  return (
    <Flex vertical gap={18}>
      <PageHeader
        icon="procedures"
        title={t("admin.pr.title")}
        subtitle={
          current === undefined
            ? undefined
            : `${t("admin.pr.current", { version: current.version, by: current.publishedBy })} ${new Date(current.publishedAt).toLocaleString(locale)}`
        }
        badge={
          <Space size={6}>
            {current === undefined && <Tag>{t("admin.pr.unpublished")}</Tag>}
            {dirty && <Tag color="gold">{t("admin.pr.dirty")}</Tag>}
          </Space>
        }
        actions={
          <Space wrap>
            <Button onClick={() => setHistory(true)} disabled={versions.length === 0}>
              {t("admin.pr.history")}
            </Button>
            <Button
              disabled={!dirty || problem !== undefined}
              onClick={() =>
                setComparing({
                  title:
                    current === undefined
                      ? t("admin.pr.diffFresh")
                      : t("admin.pr.diff", { version: current.version }),
                  before: policyOf(current),
                  after: payload(),
                })
              }
            >
              {t("admin.pr.viewDiff")}
            </Button>
            <Button
              disabled={!dirty}
              onClick={() => {
                setDraft(origin);
                setNetwork(originNetwork);
                setBrowserNet(originBrowserNet);
                setPermissions(originPermissions);
                setGates(originRules.gates);
                setChecks(originRules.checks);
                setStandards(originRules.standards);
                setServers(originRules.mcpServers);
                setHooks(originRules.hooks);
                setProjects(originRules.projects);
                setDepartments(originRules.departments);
                setExtensions(originRules.extensions);
              }}
            >
              {t("admin.pr.discard")}
            </Button>
            <Popconfirm
              title={t(draft.length === 0 ? "admin.pr.pubEmpty" : "admin.pr.pubAsk")}
              description={draft.length === 0 ? t("admin.pr.pubEmptySub") : t("admin.pr.pubSub")}
              onConfirm={publish}
              disabled={!dirty || problem !== undefined}
            >
              <Button
                type="primary"
                loading={publishing}
                disabled={!dirty || problem !== undefined}
              >
                {t("admin.pr.publish")}
              </Button>
            </Popconfirm>
          </Space>
        }
      />

      {dirty && problem !== undefined && <Alert type="warning" showIcon message={problem} />}
      {current === undefined && draft.length === 0 && (
        <Alert
          type="info"
          showIcon
          message={t("admin.pr.builtinNote")}
          description={t("admin.pr.builtinSub")}
          action={<Button onClick={() => setDraft(starter())}>{t("admin.pr.fromBuiltin")}</Button>}
        />
      )}

      <Tabs
        items={[
          {
            key: "procedures",
            label: t("admin.pr.tab.procedures"),
            children: (
              <Flex vertical gap={16}>
                {draft.length === 0 ? (
                  <Empty description={t("admin.pr.empty")} />
                ) : (
                  draft.map((procedure, index) => (
                    <Card
                      // biome-ignore lint/suspicious/noArrayIndexKey: the identifier is being typed, so only the position is stable
                      key={index}
                      title={
                        <Space wrap>
                          <Input
                            value={procedure.title}
                            placeholder={t("admin.pr.name")}
                            style={{ width: 220 }}
                            onChange={(event) => setProcedure(index, { title: event.target.value })}
                          />
                          <Input
                            value={procedure.id}
                            placeholder={t("admin.pr.idPh")}
                            style={{ width: 220 }}
                            onChange={(event) => setProcedure(index, { id: event.target.value })}
                          />
                        </Space>
                      }
                      extra={
                        <Popconfirm
                          title={t("admin.pr.delAsk")}
                          onConfirm={() => setDraft(draft.filter((_, at) => at !== index))}
                        >
                          <Button danger size="small">
                            {t("admin.pr.del")}
                          </Button>
                        </Popconfirm>
                      }
                    >
                      <Flex vertical gap={12}>
                        {procedure.steps.map((step, at) => (
                          <Card
                            // biome-ignore lint/suspicious/noArrayIndexKey: steps have no identity other than their position
                            key={at}
                            size="small"
                            type="inner"
                            title={t("admin.pr.stepN", { n: at + 1 })}
                            extra={
                              <Space size={4}>
                                <Button
                                  size="small"
                                  disabled={at === 0}
                                  onClick={() => moveStep(index, at, -1)}
                                >
                                  {t("admin.pr.up")}
                                </Button>
                                <Button
                                  size="small"
                                  disabled={at === procedure.steps.length - 1}
                                  onClick={() => moveStep(index, at, 1)}
                                >
                                  {t("admin.pr.down")}
                                </Button>
                                <Button
                                  size="small"
                                  danger
                                  onClick={() =>
                                    setProcedure(index, {
                                      steps: procedure.steps.filter(
                                        (_, position) => position !== at,
                                      ),
                                    })
                                  }
                                >
                                  {t("admin.pr.del")}
                                </Button>
                              </Space>
                            }
                          >
                            <Flex vertical gap={10}>
                              <Input
                                value={step.title}
                                placeholder={t("admin.pr.stepName")}
                                onChange={(event) =>
                                  setStep(index, at, { title: event.target.value })
                                }
                              />
                              <div>
                                <Typography.Text type="secondary">
                                  {t("admin.pr.stepTools")}
                                </Typography.Text>
                                <Checkbox.Group
                                  value={step.tools}
                                  options={TOOL_NAMES.map((tool) => ({
                                    value: tool,
                                    label: t(TOOLS[tool]),
                                  }))}
                                  onChange={(tools) =>
                                    // Kept in the canonical order whatever order they were ticked in.
                                    setStep(index, at, {
                                      tools: TOOL_NAMES.filter((tool) =>
                                        (tools as string[]).includes(tool),
                                      ),
                                    })
                                  }
                                />
                                {step.tools.includes("shell_run") &&
                                  !step.tools.includes("file_edit") &&
                                  !step.tools.includes("file_write") && (
                                    <div>
                                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                        {t("admin.pr.shellNote")}
                                      </Typography.Text>
                                    </div>
                                  )}
                              </div>
                              <Input.TextArea
                                value={step.prompt}
                                autoSize={{ minRows: 2, maxRows: 8 }}
                                placeholder={t("admin.pr.stepPrompt")}
                                onChange={(event) =>
                                  setStep(index, at, { prompt: event.target.value })
                                }
                              />
                            </Flex>
                          </Card>
                        ))}
                        <Button
                          type="dashed"
                          onClick={() =>
                            setProcedure(index, { steps: [...procedure.steps, NEW_STEP] })
                          }
                        >
                          {t("admin.pr.addStep")}
                        </Button>
                      </Flex>
                    </Card>
                  ))
                )}
                <Button
                  type="dashed"
                  onClick={() => setDraft([...draft, { id: "", title: "", steps: [NEW_STEP] }])}
                >
                  {t("admin.pr.add")}
                </Button>
              </Flex>
            ),
          },
          {
            key: "permissions",
            label: t("admin.pr.tab.perms"),
            children: (
              <Flex vertical gap={16}>
                <PermissionsCard value={permissions} onChange={setPermissions} />
              </Flex>
            ),
          },
          {
            key: "checks",
            label: t("admin.pr.tab.checks"),
            children: (
              <Flex vertical gap={16}>
                <Card title={t("admin.pr.gates")}>
                  <Flex vertical gap={12}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t("admin.pr.gatesNote")}
                    </Typography.Text>
                    <GateRows rows={gates} onChange={setGates} />
                  </Flex>
                </Card>

                <Card title={t("admin.pr.standards")}>
                  <Flex vertical gap={12}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t("admin.pr.standardsNote")}
                    </Typography.Text>
                    <Input.TextArea
                      value={standards}
                      autoSize={{ minRows: 4, maxRows: 20 }}
                      maxLength={20000}
                      placeholder={t("admin.pr.standardsPh")}
                      onChange={(event) => setStandards(event.target.value)}
                    />
                  </Flex>
                </Card>

                <Card title={t("admin.pr.checks")}>
                  <Flex vertical gap={12}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t("admin.pr.checksNote")}
                    </Typography.Text>
                    <GateRows rows={checks} onChange={setChecks} />
                  </Flex>
                </Card>
              </Flex>
            ),
          },
          {
            key: "tools",
            label: t("admin.pr.tab.tools"),
            children: (
              <Flex vertical gap={16}>
                <Card title={t("admin.pr.mcp")}>
                  <Flex vertical gap={12}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t("admin.pr.mcpNote")}
                    </Typography.Text>
                    {servers.map((server, at) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: a server has no identity other than its position
                      <Flex key={at} gap={8} wrap>
                        <Input
                          value={server.name}
                          placeholder={t("admin.pr.mcpName")}
                          style={{ width: 180 }}
                          onChange={(event) =>
                            setServers(
                              servers.map((item, index) =>
                                index === at ? { ...item, name: event.target.value } : item,
                              ),
                            )
                          }
                        />
                        <Input
                          value={server.command}
                          placeholder={t("admin.pr.mcpCmd")}
                          style={{ flex: 1, minWidth: 240 }}
                          onChange={(event) =>
                            setServers(
                              servers.map((item, index) =>
                                index === at ? { ...item, command: event.target.value } : item,
                              ),
                            )
                          }
                        />
                        {/^https?:\/\//i.test(server.command.trim()) && (
                          <Checkbox
                            checked={server.identity === "user"}
                            onChange={(event) =>
                              setServers(
                                servers.map((item, index) =>
                                  index === at
                                    ? event.target.checked
                                      ? { ...item, identity: "user" as const }
                                      : (({ identity: _identity, ...rest }) => rest)(item)
                                    : item,
                                ),
                              )
                            }
                          >
                            {t("admin.pr.mcpIdentity")}
                          </Checkbox>
                        )}
                        {!/^https?:\/\//i.test(server.command.trim()) && (
                          <>
                            <Input
                              value={server.dir ?? ""}
                              placeholder={t("admin.pr.mcpDir")}
                              style={{ width: 160 }}
                              onChange={(event) =>
                                setServers(
                                  servers.map((item, index) =>
                                    index === at
                                      ? event.target.value.trim() === ""
                                        ? (({ dir: _dir, ...rest }) => rest)(item)
                                        : { ...item, dir: event.target.value }
                                      : item,
                                  ),
                                )
                              }
                            />
                            <Input
                              value={(server.network ?? []).join(", ")}
                              placeholder={t("admin.pr.mcpNetwork")}
                              style={{ width: 220 }}
                              onChange={(event) =>
                                setServers(
                                  servers.map((item, index) =>
                                    index === at
                                      ? event.target.value.trim() === ""
                                        ? (({ network: _network, ...rest }) => rest)(item)
                                        : {
                                            ...item,
                                            network: event.target.value
                                              .split(",")
                                              .map((part) => part.trim())
                                              .filter((part) => part !== ""),
                                          }
                                      : item,
                                  ),
                                )
                              }
                            />
                          </>
                        )}
                        <Button
                          danger
                          onClick={() => setServers(servers.filter((_, index) => index !== at))}
                        >
                          {t("admin.pr.del")}
                        </Button>
                      </Flex>
                    ))}
                    <Button
                      type="dashed"
                      onClick={() => setServers([...servers, { name: "", command: "" }])}
                    >
                      {t("admin.pr.addServer")}
                    </Button>
                  </Flex>
                </Card>

                <Card title={t("admin.pr.hooks")}>
                  <Flex vertical gap={12}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t("admin.pr.hooksNote")}
                    </Typography.Text>
                    {hooks.map((hook, at) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: a hook has no identity other than its position
                      <Flex key={at} gap={8} wrap>
                        <Select
                          value={hook.event}
                          style={{ width: 150 }}
                          options={[
                            { value: "before_tool", label: "before_tool" },
                            { value: "after_tool", label: "after_tool" },
                            { value: "stop", label: "stop" },
                            { value: "prompt", label: "prompt" },
                            { value: "session_start", label: "session_start" },
                            { value: "pre_compact", label: "pre_compact" },
                            { value: "subagent_stop", label: "subagent_stop" },
                          ]}
                          onChange={(event) =>
                            setHooks(
                              hooks.map((item, index) =>
                                index === at
                                  ? { ...item, event: event as OrgHookDraft["event"] }
                                  : item,
                              ),
                            )
                          }
                        />
                        <Input
                          value={hook.match}
                          placeholder={t("admin.pr.hookMatch")}
                          style={{ width: 220 }}
                          onChange={(event) =>
                            setHooks(
                              hooks.map((item, index) =>
                                index === at ? { ...item, match: event.target.value } : item,
                              ),
                            )
                          }
                        />
                        <Input
                          value={hook.command}
                          placeholder={t("admin.pr.hookCmd")}
                          style={{ flex: 1, minWidth: 240 }}
                          onChange={(event) =>
                            setHooks(
                              hooks.map((item, index) =>
                                index === at ? { ...item, command: event.target.value } : item,
                              ),
                            )
                          }
                        />
                        <Button
                          danger
                          onClick={() => setHooks(hooks.filter((_, index) => index !== at))}
                        >
                          {t("admin.pr.del")}
                        </Button>
                      </Flex>
                    ))}
                    <Button
                      type="dashed"
                      onClick={() =>
                        setHooks([...hooks, { event: "before_tool", match: "*", command: "" }])
                      }
                    >
                      {t("admin.pr.addHook")}
                    </Button>
                  </Flex>
                </Card>
              </Flex>
            ),
          },
          {
            key: "projects",
            label: t("admin.pr.tab.projects"),
            children: (
              <Flex vertical gap={16}>
                <Card title={t("admin.pr.tab.projects")}>
                  <Flex vertical gap={12}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t("admin.pr.projectsNote")}
                    </Typography.Text>
                    {projects.map((project, at) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: a project override has no identity other than its position
                      <Card key={at} size="small" type="inner">
                        <Flex vertical gap={12}>
                          <Flex gap={8} wrap align="center">
                            <Input
                              value={project.key}
                              placeholder={t("admin.pr.projKeyPh")}
                              style={{ width: 240, fontFamily: "monospace" }}
                              onChange={(event) => setProject(at, { key: event.target.value })}
                            />
                            <Select
                              value={project.recordSessions}
                              style={{ width: 200 }}
                              options={[
                                { value: "inherit", label: t("admin.pr.replayInherit") },
                                { value: "on", label: t("admin.pr.replayOn") },
                                { value: "off", label: t("admin.pr.replayOff") },
                              ]}
                              onChange={(value) =>
                                setProject(at, {
                                  recordSessions: value as ProjectDraft["recordSessions"],
                                })
                              }
                            />
                            <Select
                              value={project.dlp}
                              style={{ width: 240 }}
                              options={[
                                { value: "inherit", label: t("admin.pr.dlpInherit") },
                                { value: "secrets-mapped", label: t("admin.pr.dlpSecretsMapped") },
                                { value: "secrets", label: t("admin.pr.dlpSecrets") },
                                { value: "full-mapped", label: t("admin.pr.dlpFullMapped") },
                                { value: "full", label: t("admin.pr.dlpFull") },
                                { value: "off", label: t("admin.pr.dlpOff") },
                              ]}
                              onChange={(value) =>
                                setProject(at, { dlp: value as ProjectDraft["dlp"] })
                              }
                            />
                            <Button
                              danger
                              onClick={() =>
                                setProjects(projects.filter((_, index) => index !== at))
                              }
                            >
                              {t("admin.pr.del")}
                            </Button>
                          </Flex>
                          <Input.TextArea
                            value={project.standards}
                            autoSize={{ minRows: 2, maxRows: 8 }}
                            placeholder={t("admin.pr.projStandards")}
                            onChange={(event) => setProject(at, { standards: event.target.value })}
                          />
                          <Flex gap={8} wrap align="center">
                            <Typography.Text style={{ width: 90 }}>
                              {t("admin.pr.projNetwork")}
                            </Typography.Text>
                            <Select
                              value={project.networkChoice}
                              style={{ width: 260 }}
                              options={[
                                { value: "inherit", label: t("admin.pr.netInherit") },
                                { value: "allowlist", label: t("admin.pr.netAllow") },
                                { value: "open", label: t("admin.pr.netOpen") },
                              ]}
                              onChange={(value) =>
                                setProject(at, {
                                  networkChoice: value as ProjectDraft["networkChoice"],
                                })
                              }
                            />
                          </Flex>
                          {(project.networkChoice === "allowlist" ||
                            project.networkChoice === "open") && (
                            <Input.TextArea
                              value={project.networkText}
                              autoSize={{ minRows: 2, maxRows: 8 }}
                              placeholder={t("admin.pr.netPh")}
                              style={{ fontFamily: "monospace" }}
                              onChange={(event) =>
                                setProject(at, { networkText: event.target.value })
                              }
                            />
                          )}
                          {project.networkChoice === "open" && (
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              {t("admin.pr.netOpenNote")}
                            </Typography.Text>
                          )}
                          <Checkbox
                            checked={project.gates !== null}
                            onChange={(event) =>
                              setProject(at, {
                                gates: event.target.checked ? [] : null,
                              })
                            }
                          >
                            {t("admin.pr.projGates")}
                          </Checkbox>
                          {project.gates !== null && (
                            <GateRows
                              rows={project.gates}
                              onChange={(next) => setProject(at, { gates: next })}
                            />
                          )}
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            {t("admin.pr.projChecks")}
                          </Typography.Text>
                          <GateRows
                            rows={project.checks}
                            onChange={(next) => setProject(at, { checks: next })}
                          />
                          <Checkbox
                            checked={project.servers !== null}
                            onChange={(event) =>
                              setProject(at, {
                                servers: event.target.checked ? [] : null,
                              })
                            }
                          >
                            {t("admin.pr.projMcp")}
                          </Checkbox>
                          {(project.servers ?? []).map((server, sat) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: a server has no identity other than its position
                            <Flex key={sat} gap={8} wrap>
                              <Input
                                value={server.name}
                                placeholder={t("admin.pr.mcpName")}
                                style={{ width: 160 }}
                                onChange={(event) =>
                                  setProject(at, {
                                    servers: (project.servers ?? []).map((item, index) =>
                                      index === sat ? { ...item, name: event.target.value } : item,
                                    ),
                                  })
                                }
                              />
                              <Input
                                value={server.command}
                                placeholder={t("admin.pr.mcpCmd")}
                                style={{ flex: 1, minWidth: 200 }}
                                onChange={(event) =>
                                  setProject(at, {
                                    servers: (project.servers ?? []).map((item, index) =>
                                      index === sat
                                        ? { ...item, command: event.target.value }
                                        : item,
                                    ),
                                  })
                                }
                              />
                              <Button
                                danger
                                onClick={() =>
                                  setProject(at, {
                                    servers: (project.servers ?? []).filter(
                                      (_, index) => index !== sat,
                                    ),
                                  })
                                }
                              >
                                {t("admin.pr.del")}
                              </Button>
                            </Flex>
                          ))}
                          {project.servers !== null && (
                            <Button
                              type="dashed"
                              onClick={() =>
                                setProject(at, {
                                  servers: [...(project.servers ?? []), { name: "", command: "" }],
                                })
                              }
                            >
                              {t("admin.pr.addServer")}
                            </Button>
                          )}
                          <Checkbox
                            checked={project.hooks !== null}
                            onChange={(event) =>
                              setProject(at, {
                                hooks: event.target.checked ? [] : null,
                              })
                            }
                          >
                            {t("admin.pr.projHooks")}
                          </Checkbox>
                          {(project.hooks ?? []).map((hook, hat) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: a hook has no identity other than its position
                            <Flex key={hat} gap={8} wrap>
                              <Select
                                value={hook.event}
                                style={{ width: 140 }}
                                options={[
                                  { value: "before_tool", label: "before_tool" },
                                  { value: "after_tool", label: "after_tool" },
                                  { value: "stop", label: "stop" },
                                  { value: "prompt", label: "prompt" },
                                  { value: "session_start", label: "session_start" },
                                  { value: "pre_compact", label: "pre_compact" },
                                  { value: "subagent_stop", label: "subagent_stop" },
                                ]}
                                onChange={(value) =>
                                  setProject(at, {
                                    hooks: (project.hooks ?? []).map((item, index) =>
                                      index === hat
                                        ? { ...item, event: value as OrgHookDraft["event"] }
                                        : item,
                                    ),
                                  })
                                }
                              />
                              <Input
                                value={hook.match}
                                placeholder={t("admin.pr.hookMatch")}
                                style={{ width: 180 }}
                                onChange={(event) =>
                                  setProject(at, {
                                    hooks: (project.hooks ?? []).map((item, index) =>
                                      index === hat ? { ...item, match: event.target.value } : item,
                                    ),
                                  })
                                }
                              />
                              <Input
                                value={hook.command}
                                placeholder={t("admin.pr.hookCmd")}
                                style={{ flex: 1, minWidth: 200 }}
                                onChange={(event) =>
                                  setProject(at, {
                                    hooks: (project.hooks ?? []).map((item, index) =>
                                      index === hat
                                        ? { ...item, command: event.target.value }
                                        : item,
                                    ),
                                  })
                                }
                              />
                              <Button
                                danger
                                onClick={() =>
                                  setProject(at, {
                                    hooks: (project.hooks ?? []).filter(
                                      (_, index) => index !== hat,
                                    ),
                                  })
                                }
                              >
                                {t("admin.pr.del")}
                              </Button>
                            </Flex>
                          ))}
                          {project.hooks !== null && (
                            <Button
                              type="dashed"
                              onClick={() =>
                                setProject(at, {
                                  hooks: [
                                    ...(project.hooks ?? []),
                                    { event: "before_tool", match: "*", command: "" },
                                  ],
                                })
                              }
                            >
                              {t("admin.pr.addHook")}
                            </Button>
                          )}
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            {t("admin.pr.projAdvanced")}
                          </Typography.Text>
                          <Input.TextArea
                            value={project.proceduresJson}
                            rows={3}
                            placeholder={t("admin.pr.projProcedures")}
                            style={{ fontFamily: "monospace" }}
                            onChange={(event) =>
                              setProject(at, { proceduresJson: event.target.value })
                            }
                          />
                          <Input.TextArea
                            value={project.permissionsJson}
                            rows={3}
                            placeholder={t("admin.pr.projPermissions")}
                            style={{ fontFamily: "monospace" }}
                            onChange={(event) =>
                              setProject(at, { permissionsJson: event.target.value })
                            }
                          />
                        </Flex>
                      </Card>
                    ))}
                    <Button
                      type="dashed"
                      onClick={() => setProjects([...projects, { ...NEW_PROJECT }])}
                    >
                      {t("admin.pr.addProject")}
                    </Button>
                  </Flex>
                </Card>
                <Card title={t("admin.pr.tab.depts")}>
                  <Flex vertical gap={12}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t("admin.pr.deptsNote")}
                    </Typography.Text>
                    {departments.map((department, at) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: a department has no identity other than its position
                      <Card key={at} size="small" type="inner">
                        <Flex vertical gap={12}>
                          <Flex gap={8} wrap align="center">
                            <Input
                              value={department.name}
                              placeholder={t("admin.pr.deptNamePh")}
                              style={{ width: 240 }}
                              onChange={(event) => setDepartment(at, { name: event.target.value })}
                            />
                            <InputNumber
                              value={department.dailyTokens}
                              min={0}
                              step={1000000}
                              addonAfter={t("admin.pr.deptTokens")}
                              style={{ width: 300 }}
                              onChange={(value) => setDepartment(at, { dailyTokens: value ?? 0 })}
                            />
                            <Button
                              danger
                              onClick={() =>
                                setDepartments(departments.filter((_, index) => index !== at))
                              }
                            >
                              {t("admin.pr.del")}
                            </Button>
                          </Flex>
                          <Input.TextArea
                            value={department.standards}
                            autoSize={{ minRows: 2, maxRows: 8 }}
                            placeholder={t("admin.pr.deptStandards")}
                            onChange={(event) =>
                              setDepartment(at, { standards: event.target.value })
                            }
                          />
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            {t("admin.pr.deptChecks")}
                          </Typography.Text>
                          <GateRows
                            rows={department.checks}
                            onChange={(next) => setDepartment(at, { checks: next })}
                          />
                        </Flex>
                      </Card>
                    ))}
                    <Button
                      type="dashed"
                      onClick={() =>
                        setDepartments([
                          ...departments,
                          { name: "", standards: "", dailyTokens: 0, checks: [] },
                        ])
                      }
                    >
                      {t("admin.pr.addDept")}
                    </Button>
                  </Flex>
                </Card>
              </Flex>
            ),
          },
          {
            key: "extensions",
            label: t("admin.pr.tab.market"),
            children: (
              <Flex vertical gap={16}>
                <Card title={t("admin.pr.tab.market")}>
                  <Flex vertical gap={12}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t("admin.pr.marketNote")}
                    </Typography.Text>
                    <Checkbox
                      checked={extensions.disabled}
                      onChange={(event) =>
                        setExtensions({ ...extensions, disabled: event.target.checked })
                      }
                    >
                      {t("admin.pr.marketOff")}
                    </Checkbox>
                    <Radio.Group
                      value={extensions.types === "all" ? "all" : "some"}
                      onChange={(event) =>
                        setExtensions({
                          ...extensions,
                          types: event.target.value === "all" ? "all" : ["hero-card", "theme"],
                        })
                      }
                      options={[
                        { value: "all", label: t("admin.pr.marketAll") },
                        { value: "some", label: t("admin.pr.marketSome") },
                      ]}
                    />
                    {extensions.types !== "all" && (
                      <Checkbox.Group
                        value={extensions.types}
                        options={EXTENSION_TYPES.map((type) => ({
                          value: type,
                          label: t(EXTENSION_LABELS[type]),
                        }))}
                        onChange={(types) =>
                          setExtensions({ ...extensions, types: types as ExtensionType[] })
                        }
                      />
                    )}
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t("admin.pr.marketSources")}
                    </Typography.Text>
                    <pre style={{ margin: 0, fontSize: 12 }}>
                      {`[
                {
                  "id": "intranet",
                  "name": "intranet mirror",
                  "url": "https://mirror.corp.example/kaelvik-market/index.json",
                  "keys": { "corp-2026": "<64-hex public key>" }
                }
              ]`}
                    </pre>
                    <Input.TextArea
                      rows={6}
                      value={extensions.sourcesText}
                      placeholder="[]"
                      onChange={(event) =>
                        setExtensions({ ...extensions, sourcesText: event.target.value })
                      }
                      style={{ fontFamily: "monospace" }}
                    />
                  </Flex>
                </Card>
              </Flex>
            ),
          },
          {
            key: "devices",
            label: t("admin.pr.tab.devices"),
            children: (
              <Flex vertical gap={16}>
                <Card title={t("admin.pr.tab.devices")}>
                  <Flex vertical gap={12}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t("admin.pr.devicesNote")}
                    </Typography.Text>
                    <Checkbox
                      checked={requireDevices}
                      onChange={(event) => setRequireDevices(event.target.checked)}
                    >
                      {t("admin.pr.requireDevices")}
                    </Checkbox>
                  </Flex>
                </Card>
                <Card title={t("admin.pr.replay")}>
                  <Flex vertical gap={12}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t("admin.pr.replayNote")}
                    </Typography.Text>
                    <Checkbox
                      checked={recordSessions}
                      onChange={(event) => setRecordSessions(event.target.checked)}
                    >
                      {t("admin.pr.recordSessions")}
                    </Checkbox>
                  </Flex>
                </Card>
                <Card title={t("admin.pr.dlp")}>
                  <Flex vertical gap={12}>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t("admin.pr.dlpNote")}
                    </Typography.Text>
                    <Select
                      value={dlp}
                      style={{ width: 360 }}
                      options={[
                        { value: "", label: t("admin.pr.dlpUnset") },
                        { value: "secrets-mapped", label: t("admin.pr.dlpSecretsMapped") },
                        { value: "secrets", label: t("admin.pr.dlpSecrets") },
                        { value: "full-mapped", label: t("admin.pr.dlpFullMapped") },
                        { value: "full", label: t("admin.pr.dlpFull") },
                        { value: "off", label: t("admin.pr.dlpOff") },
                      ]}
                      onChange={(value) => setDlp(value as typeof dlp)}
                    />
                    {dlp !== "" && dlp !== "off" && (
                      <>
                        <Flex align="center" gap={8} wrap>
                          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                            {t("admin.pr.dlpCombine")}
                          </Typography.Text>
                          <Select
                            value={dlpCombine}
                            style={{ width: 420 }}
                            options={[
                              { value: "only", label: t("admin.pr.dlpCombineOnly") },
                              { value: "merge", label: t("admin.pr.dlpCombineMerge") },
                              { value: "off", label: t("admin.pr.dlpCombineOff") },
                            ]}
                            onChange={(value) => setDlpCombine(value as typeof dlpCombine)}
                          />
                        </Flex>
                        {dlpCombine !== "off" && (
                          <>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              {t("admin.pr.dlpBuiltinNote")}
                            </Typography.Text>
                            <Flex wrap gap={4}>
                              {BUILTIN_RULES.map((rule) => (
                                <Checkbox
                                  key={rule.id}
                                  checked={!dlpDisabled.includes(rule.id)}
                                  onChange={(event) =>
                                    setDlpDisabled((held) =>
                                      event.target.checked
                                        ? held.filter((id) => id !== rule.id)
                                        : [...held, rule.id],
                                    )
                                  }
                                >
                                  {t(`admin.pr.rule.${rule.id}` as MessageKey)}
                                </Checkbox>
                              ))}
                            </Flex>
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              {t("admin.pr.dlpDomainsNote")}
                            </Typography.Text>
                            <Select
                              mode="tags"
                              value={dlpDomains}
                              onChange={setDlpDomains}
                              placeholder={t("admin.pr.dlpDomains")}
                              open={false}
                              suffixIcon={null}
                              tokenSeparators={[",", " ", "，"]}
                            />
                            <Flex align="center" gap={8}>
                              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                                {t("admin.pr.dlpCustom")}
                              </Typography.Text>
                              <Button
                                size="small"
                                onClick={() =>
                                  setDlpCustom((held) => [
                                    ...held,
                                    {
                                      ref: `r${dlpRef++}`,
                                      name: "",
                                      pattern: "",
                                      group: 0,
                                      insensitive: false,
                                    },
                                  ])
                                }
                              >
                                {t("admin.pr.dlpRuleAdd")}
                              </Button>
                            </Flex>
                            {dlpCustom.map((rule, at) => (
                              <Flex key={rule.ref} align="center" gap={8} wrap>
                                <Input
                                  value={rule.name}
                                  placeholder={t("admin.pr.dlpRuleName")}
                                  style={{ width: 180 }}
                                  onChange={(event) =>
                                    setDlpCustom((held) =>
                                      held.map((item, at2) =>
                                        at2 === at ? { ...item, name: event.target.value } : item,
                                      ),
                                    )
                                  }
                                />
                                <Input
                                  value={rule.pattern}
                                  placeholder={t("admin.pr.dlpRulePattern")}
                                  style={{ width: 320, fontFamily: "monospace" }}
                                  status={
                                    rule.pattern !== "" && !regexOk(rule.pattern) ? "error" : ""
                                  }
                                  onChange={(event) =>
                                    setDlpCustom((held) =>
                                      held.map((item, at2) =>
                                        at2 === at
                                          ? { ...item, pattern: event.target.value }
                                          : item,
                                      ),
                                    )
                                  }
                                />
                                <InputNumber
                                  min={0}
                                  value={rule.group}
                                  title={t("admin.pr.dlpRuleGroup")}
                                  style={{ width: 80 }}
                                  onChange={(value) =>
                                    setDlpCustom((held) =>
                                      held.map((item, at2) =>
                                        at2 === at ? { ...item, group: value ?? 0 } : item,
                                      ),
                                    )
                                  }
                                />
                                <Checkbox
                                  checked={rule.insensitive}
                                  onChange={(event) =>
                                    setDlpCustom((held) =>
                                      held.map((item, at2) =>
                                        at2 === at
                                          ? { ...item, insensitive: event.target.checked }
                                          : item,
                                      ),
                                    )
                                  }
                                >
                                  {t("admin.pr.dlpRuleInsensitive")}
                                </Checkbox>
                                <Button
                                  size="small"
                                  danger
                                  onClick={() =>
                                    setDlpCustom((held) => held.filter((_, at2) => at2 !== at))
                                  }
                                >
                                  {t("admin.pr.dlpRuleDel")}
                                </Button>
                              </Flex>
                            ))}
                          </>
                        )}
                      </>
                    )}
                  </Flex>
                </Card>
              </Flex>
            ),
          },
          {
            key: "network",
            label: t("admin.pr.tab.network"),
            children: (
              <Flex vertical gap={16}>
                <Card title={t("admin.pr.tab.network")}>
                  <Flex vertical gap={12}>
                    <Radio.Group
                      value={network.choice}
                      onChange={(event) =>
                        setNetwork({
                          ...network,
                          choice: event.target.value as NetworkDraft["choice"],
                        })
                      }
                      options={[
                        {
                          value: "builtin",
                          label: t("admin.pr.netBuiltin"),
                        },
                        { value: "allowlist", label: t("admin.pr.netAllow") },
                        { value: "open", label: t("admin.pr.netOpen") },
                      ]}
                    />
                    {network.choice !== "builtin" && (
                      <Input.TextArea
                        value={network.text}
                        autoSize={{ minRows: 4, maxRows: 14 }}
                        placeholder={t("admin.pr.netPh")}
                        onChange={(event) => setNetwork({ ...network, text: event.target.value })}
                      />
                    )}
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t(network.choice === "open" ? "admin.pr.netOpenNote" : "admin.pr.netNote")}
                    </Typography.Text>
                  </Flex>
                </Card>
                <Card title={t("admin.pr.netBrowser")}>
                  <Flex vertical gap={12}>
                    {(["agent", "human"] as const).map((dim) => (
                      <Flex key={dim} gap={12} align="center" wrap>
                        <Typography.Text style={{ width: 200 }}>
                          {t(
                            dim === "agent"
                              ? "admin.pr.netBrowserAgent"
                              : "admin.pr.netBrowserHuman",
                          )}
                        </Typography.Text>
                        <Radio.Group
                          value={browserNet[dim]}
                          onChange={(event) =>
                            setBrowserNet({
                              ...browserNet,
                              [dim]: event.target.value as "enforced" | "open" | "member",
                            })
                          }
                          options={[
                            { value: "enforced", label: t("admin.pr.netBrowserEnforced") },
                            { value: "open", label: t("admin.pr.netBrowserOpen") },
                            { value: "member", label: t("admin.pr.netBrowserMember") },
                          ]}
                        />
                      </Flex>
                    ))}
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {t("admin.pr.netBrowserNote")}
                    </Typography.Text>
                  </Flex>
                </Card>
              </Flex>
            ),
          },
        ]}
      />

      <Drawer
        title={t("admin.pr.history")}
        width={520}
        open={history}
        onClose={() => setHistory(false)}
      >
        <List
          dataSource={versions}
          renderItem={(entry) => (
            <List.Item
              actions={[
                <Button
                  key="diff"
                  size="small"
                  onClick={() => {
                    const previous = versions.find((other) => other.version < entry.version);
                    setComparing({
                      title:
                        previous === undefined
                          ? t("admin.pr.verFirst", { version: entry.version })
                          : t("admin.pr.verDiff", { from: previous.version, to: entry.version }),
                      before: policyOf(previous),
                      after: policyOf(entry),
                    });
                  }}
                >
                  {t("admin.pr.verCompare")}
                </Button>,
                <Button
                  key="use"
                  size="small"
                  onClick={() => {
                    setDraft(entry.procedures);
                    setNetwork(editable(entry.network));
                    setPermissions(permissionsDraft(entry.permissions));
                    setGates(entry.gates ?? []);
                    setStandards(entry.standards ?? "");
                    setServers(entry.mcpServers ?? []);
                    setHooks(
                      (entry.hooks ?? []).map((hook) => ({ ...hook, match: hook.match ?? "" })),
                    );
                    setProjects(
                      Object.entries(entry.projects ?? {}).map(([key, rules]) =>
                        projectDraftOf(key, rules),
                      ),
                    );
                    setDepartments(
                      Object.entries(entry.departments ?? {}).map(([name, rules]) => ({
                        name,
                        standards: rules.standards ?? "",
                        dailyTokens: rules.dailyTokens ?? 0,
                        checks: rules.checks ?? [],
                      })),
                    );
                    setExtensions(extensionDraft(entry.extensions));
                    setHistory(false);
                  }}
                >
                  {t("admin.pr.verUse")}
                </Button>,
              ]}
            >
              <List.Item.Meta
                title={
                  <>
                    {t("admin.pr.verN", { version: entry.version })}
                    {entry.version === current?.version && (
                      <Tag color="blue" style={{ marginLeft: 8 }}>
                        {t("admin.pr.verCurrent")}
                      </Tag>
                    )}
                  </>
                }
                description={
                  <>
                    {entry.publishedBy} · {new Date(entry.publishedAt).toLocaleString(locale)}
                    <br />
                    {entry.procedures.length === 0
                      ? t("admin.pr.none")
                      : entry.procedures
                          .map((procedure) =>
                            t("admin.pr.verSteps", {
                              title: procedure.title,
                              count: procedure.steps.length,
                            }),
                          )
                          .join("、")}
                  </>
                }
              />
            </List.Item>
          )}
        />
      </Drawer>

      <Modal
        title={comparing?.title}
        open={comparing !== undefined}
        onCancel={() => setComparing(undefined)}
        footer={null}
        width={760}
        zIndex={1100}
      >
        {comparing !== undefined && (
          <PolicyDiff before={comparing.before} after={comparing.after} />
        )}
      </Modal>
    </Flex>
  );
}
