import type { MessageKey } from "@kaelvik/i18n";
import { type CSSProperties, useCallback, useEffect, useState } from "react";
import {
  type ActiveExtensions,
  type AppInfo,
  type AuditEntry,
  type AuthState,
  type CustomArt,
  projectName,
  type RunnerTaskView,
  type Stats,
  type UsageRange,
} from "../../shared.js";
import { HeroCard } from "./HeroCard.js";
import { Icon } from "./Icon.js";
import { useLocale, useT } from "./i18n.js";
import type { Look } from "./look.js";
import { setPref, usePrefs } from "./prefs.js";
import { Fit } from "./ui.js";

interface Props {
  info: AppInfo;
  stats: Stats;
  auth: AuthState;
  look: Look;
  onLook: (change: Partial<Look>) => void;
  onOpenSession: () => void;
  onNewSession: () => void;
  onChooseWorkspace: () => void;
  onAppearance: () => void;
  /** Opens the extension market. */
  onMarket: () => void;
  /** The hero card, while its extension is installed and enabled. */
  heroCard: ActiveExtensions["heroCard"];
  customArt: readonly CustomArt[];
  onImportArt: () => void;
  onRemoveArt: (id: string) => void;
  /** Opens one group of the settings. */
  onSettings: (group: string) => void;
  /** Starts a conversation with this request. */
  onTry: (text: string) => void;
  /** Opens the conversation a runner takeover became. */
  onOpenImported: (id: string) => void;
}

const RUNNER_STATUS: Record<RunnerTaskView["status"], MessageKey> = {
  done: "home.runner.status.done",
  failed: "sub.state.failed",
  cancelled: "home.runner.status.cancelled",
};

/** Runner tasks waiting for the signed-in member to continue on this desktop (ADR 0068). */
function RunnerTasks({
  auth,
  onOpenImported,
}: {
  auth: AuthState;
  onOpenImported: (id: string) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [tasks, setTasks] = useState<RunnerTaskView[]>([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [taking, setTaking] = useState("");
  const signedIn = auth.user !== undefined;
  const load = useCallback(async () => {
    if (!signedIn) return;
    setLoading(true);
    const result = await window.kaelvik.runnerTasks();
    setTasks(result.tasks);
    setError(result.error ?? "");
    setLoading(false);
  }, [signedIn]);
  useEffect(() => {
    setTasks([]);
    setError("");
    if (signedIn) void load();
  }, [signedIn, load]);
  if (!signedIn) return null;
  const takeover = async (task: RunnerTaskView) => {
    setTaking(task.id);
    setError("");
    const result = await window.kaelvik.takeoverRunnerTask(task.id);
    setTaking("");
    if (result.ok && result.id !== undefined) {
      onOpenImported(result.id);
      return;
    }
    setError(result.message);
    void load();
  };
  const time = (task: RunnerTaskView) =>
    new Intl.DateTimeFormat(locale, {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(task.finishedAt ?? task.createdAt);
  return (
    <div className="card runner-tasks">
      <h5>
        {t("home.runner.h")}
        <button type="button" className="link-btn" disabled={loading} onClick={() => void load()}>
          {loading ? t("home.runner.refreshing") : t("home.runner.refresh")}
        </button>
      </h5>
      {error !== "" && <div className="meta error-text">{error}</div>}
      <div className="list">
        {tasks.length === 0 && error === "" && <div>{t("home.runner.empty")}</div>}
        {tasks.slice(0, 4).map((task) => (
          <div key={task.id} className="runner-task">
            <div className="runner-task-main">
              <b className="clip">{task.repo}</b>
              <span className="meta clip">
                {t(RUNNER_STATUS[task.status])} · {time(task)} ·{" "}
                {t("home.runner.files", { n: task.changed })}
                {task.assignee !== undefined
                  ? ` · ${t("home.runner.assignee", { who: task.assignee })}`
                  : ` · ${t("home.runner.creator", { who: task.creatorLogin })}`}
              </span>
              {task.error !== "" && (
                <span className="meta clip" title={task.error}>
                  {task.error}
                </span>
              )}
            </div>
            <button
              type="button"
              className="btn"
              disabled={taking !== ""}
              onClick={() => void takeover(task)}
            >
              {taking === task.id ? t("home.runner.taking") : t("home.runner.take")}
            </button>
          </div>
        ))}
      </div>
      {tasks.length > 4 && (
        <div className="meta">{t("home.runner.more", { n: tasks.length - 4 })}</div>
      )}
    </div>
  );
}

/** The first steps for someone who has just installed the app, until they put them away. */
export function Welcome({
  info,
  onSettings,
  onChooseWorkspace,
  onTry,
}: Pick<Props, "info" | "onSettings" | "onChooseWorkspace" | "onTry">) {
  const t = useT();
  const { welcomeDone } = usePrefs();
  const hasModel = info.viaGateway || info.models.length > 0;
  const hasProject = info.workspace !== null;
  if (welcomeDone || (hasModel && hasProject)) return null;
  const steps = [
    {
      done: hasModel,
      title: t("home.welcome.model.h"),
      text: t("home.welcome.model.t"),
      actions: [
        [t("home.welcome.model.add"), () => onSettings("model")],
        [t("home.welcome.model.org"), () => onSettings("org")],
      ] as const,
    },
    {
      done: hasProject,
      title: t("home.welcome.dir.h"),
      text: t("home.welcome.dir.t"),
      actions: [[t("home.welcome.dir.pick"), onChooseWorkspace]] as const,
    },
    {
      done: false,
      title: t("home.welcome.rules.h"),
      text: t("home.welcome.rules.t"),
      actions: [[t("home.welcome.rules.view"), () => onSettings("permissions")]] as const,
    },
    {
      done: false,
      title: t("home.welcome.task.h"),
      text: t("home.welcome.task.t"),
      actions: [[t("home.welcome.task.try"), () => onTry(t("home.welcome.task.prompt"))]] as const,
    },
  ];
  return (
    <section className="welcome" aria-label={t("home.welcome.aria")}>
      <div className="welcome-head">
        <h2>{t("home.welcome.h")}</h2>
        <button type="button" className="link-btn" onClick={() => setPref("welcomeDone", true)}>
          {t("home.welcome.dismiss")}
        </button>
      </div>
      <ol>
        {steps.map((step, index) => (
          <li key={step.title} className={step.done ? "done" : ""}>
            <span className="num">{step.done ? "✓" : index + 1}</span>
            <div>
              <b>{step.title}</b>
              <p>{step.text}</p>
            </div>
            <div className="acts">
              {step.actions.map(([label, run]) => (
                <button
                  key={label}
                  type="button"
                  className="btn"
                  disabled={index === 3 && !(hasModel && hasProject)}
                  onClick={run}
                >
                  {label}
                </button>
              ))}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function Options({
  items,
  value,
  onPick,
}: {
  items: readonly (readonly [
    id: string,
    label: string,
    colour?: string | undefined,
    ink?: string | undefined,
  ])[];
  value: string;
  onPick: (id: string) => void;
}) {
  return (
    <div className="opts">
      {items.map(([id, label, colour]) => (
        <button
          type="button"
          className="opt"
          key={id}
          aria-pressed={id === value}
          onClick={() => onPick(id)}
        >
          {colour && <i style={{ "--c": colour } as CSSProperties} />}
          {label}
        </button>
      ))}
    </div>
  );
}

const RING = 2 * Math.PI * 30;

function tokens(count: number): [value: string, unit: string] {
  return count >= 1_000_000
    ? [(count / 1_000_000).toFixed(2), "M tokens"]
    : count >= 1000
      ? [(count / 1000).toFixed(1), "K tokens"]
      : [String(count), "tokens"];
}

/** Three arcs of one ring, drawn in order: allowed, asked, denied. */
function DecisionRing({ parts }: { parts: readonly (readonly [count: number, colour: string])[] }) {
  const total = parts.reduce((sum, [count]) => sum + count, 0);
  let offset = 0;
  return (
    <svg width="74" height="74" viewBox="0 0 74 74" fill="none" strokeWidth="7" aria-hidden="true">
      <circle cx="37" cy="37" r="30" stroke="var(--line)" />
      {total > 0 &&
        parts.map(([count, colour]) => {
          const length = (count / total) * RING;
          const arc = (
            <circle
              key={colour}
              cx="37"
              cy="37"
              r="30"
              stroke={colour}
              strokeDasharray={`${length} ${RING}`}
              strokeDashoffset={-offset}
              transform="rotate(-90 37 37)"
            />
          );
          offset += length;
          return arc;
        })}
    </svg>
  );
}

/** Decisions the audit viewer knows how to colour; anything new still shows, uncoloured. */
const DECISIONS: Record<string, string> = {
  allowed: "var(--ok)",
  approved: "var(--ok)",
  asked: "var(--warn)",
  denied: "var(--danger)",
  refused: "var(--danger)",
  failed: "var(--danger)",
};

/** Decisions that stopped something — the ones a person scans the log for. */
const BLOCKED = new Set(["denied", "refused", "failed", "rejected"]);
const AUDIT_KINDS = ["all", "blocked", "passed", "extension", "noted"] as const;
type AuditKind = (typeof AUDIT_KINDS)[number];

/* An entry lands under exactly one tab: a refused install is a blocking first,
 * an extension's other records are extensions, "noted" is the keep-a-record
 * kind, and everything else ran with permission. */
const auditKind = (entry: AuditEntry): Exclude<AuditKind, "all"> =>
  BLOCKED.has(entry.decision)
    ? "blocked"
    : entry.tool === "extension"
      ? "extension"
      : entry.decision === "noted"
        ? "noted"
        : "passed";

/**
 * The audit log, readable in place (the home-page button used to only reveal
 * the file). Newest first, grouped by day; the raw file is one click away for
 * export or the compliance copy, because the viewer shows a window, not the
 * whole chain.
 */
function AuditView({ onClose }: { onClose: () => void }) {
  const t = useT();
  const locale = useLocale();
  const [entries, setEntries] = useState<AuditEntry[]>();
  const [kind, setKind] = useState<AuditKind>("all");
  const [query, setQuery] = useState("");
  useEffect(() => {
    void window.kaelvik.readAudit().then(setEntries);
  }, []);
  const needle = query.trim().toLowerCase();
  const shown = (entries ?? []).filter(
    (entry) =>
      (kind === "all" || auditKind(entry) === kind) &&
      (needle === "" ||
        `${entry.tool} ${entry.target} ${entry.detail} ${entry.project} ${entry.actor}`
          .toLowerCase()
          .includes(needle)),
  );
  const counts = (entries ?? []).reduce(
    (map, entry) => {
      map[auditKind(entry)] += 1;
      return map;
    },
    { all: entries?.length ?? 0, blocked: 0, passed: 0, extension: 0, noted: 0 } as Record<
      AuditKind,
      number
    >,
  );
  const dayLabel = (ts: number): string => {
    const day = new Date(ts).toDateString();
    if (day === new Date().toDateString()) return t("home.audit.today");
    if (day === new Date(Date.now() - 864e5).toDateString()) return t("home.audit.yesterday");
    return new Date(ts).toLocaleDateString(locale, {
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  };
  let lastDay = "";
  return (
    <div className="audit-overlay" role="dialog" aria-label={t("home.audit.h")}>
      <div className="audit-head">
        <h3>{t("home.audit.h")}</h3>
        <span className="meta">{t("home.audit.sub")}</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="link-btn" onClick={() => void window.kaelvik.openAudit()}>
          {t("home.audit.reveal")}
        </button>
        <button type="button" className="link-btn" onClick={onClose}>
          {t("common.close")}
        </button>
      </div>
      <div className="audit-tools">
        <span className="range-tabs" role="tablist">
          {AUDIT_KINDS.map((key) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={kind === key}
              onClick={() => setKind(key)}
            >
              {t(`home.audit.${key}`)} <i className="audit-count">{counts[key]}</i>
            </button>
          ))}
        </span>
        <input
          className="audit-search"
          type="search"
          placeholder={t("home.audit.search")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </div>
      <div className="audit-body">
        {entries === undefined ? (
          <div className="audit-empty">{t("common.loading")}</div>
        ) : entries.length === 0 ? (
          <div className="audit-empty">{t("home.audit.empty")}</div>
        ) : shown.length === 0 ? (
          <div className="audit-empty">{t("home.audit.none")}</div>
        ) : (
          shown.map((entry) => {
            const day = new Date(entry.ts).toDateString();
            const header =
              day === lastDay ? null : <div className="audit-day">{dayLabel(entry.ts)}</div>;
            lastDay = day;
            return (
              <div key={`${entry.ts}-${entry.tool}-${entry.target}`}>
                {header}
                <div className={`audit-row${BLOCKED.has(entry.decision) ? " blocked" : ""}`}>
                  <span className="audit-ts">
                    {new Date(entry.ts).toLocaleTimeString(locale, { hour12: false })}
                  </span>
                  <span
                    className="audit-decision"
                    style={{ color: DECISIONS[entry.decision] ?? "var(--text)" }}
                  >
                    {entry.decision}
                  </span>
                  <span className="audit-tool">{entry.tool}</span>
                  <span className="audit-target" title={entry.target}>
                    {entry.target}
                  </span>
                  <span className="audit-detail" title={entry.detail}>
                    {entry.detail}
                  </span>
                  <span className="audit-who">
                    {entry.actor}
                    {entry.agent ? ` · ${t("home.audit.subagent", { name: entry.agent })}` : ""}
                    {entry.project ? ` · ${entry.project}` : ""}
                  </span>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

export function Home({
  info,
  stats,
  auth,
  look,
  onLook,
  onOpenSession,
  onNewSession,
  onChooseWorkspace,
  onAppearance,
  onMarket,
  heroCard,
  customArt,
  onImportArt,
  onRemoveArt,
  onSettings,
  onTry,
  onOpenImported,
}: Props) {
  const t = useT();
  const locale = useLocale();
  const [editing, setEditing] = useState(false);
  const [audit, setAudit] = useState(false);
  const [promptDraft, setPromptDraft] = useState("");
  const submitHomePrompt = () => {
    const text = promptDraft.trim();
    if (text === "") return;
    if (!hasProject) {
      onChooseWorkspace();
      return;
    }
    setPromptDraft("");
    onTry(text);
  };
  const today = new Intl.DateTimeFormat(locale, {
    month: "long",
    day: "numeric",
    weekday: "short",
  }).format(new Date());
  const hasProject = info.workspace !== null;
  const project = info.workspace === null ? undefined : projectName(info.workspace);
  const [range, setRange] = useState<UsageRange>("today");
  const shown = stats.history[range] ?? stats.usage;
  const used = shown.inputTokens + shown.outputTokens;
  const [amount, unit] = tokens(used);
  const cacheRate =
    shown.inputTokens > 0 ? Math.round((shown.cachedInputTokens / shown.inputTokens) * 100) : 0;
  const { allowed, asked, denied } = stats.decisions;
  const RANGES: [UsageRange, string][] = [
    ["today", t("home.range.today")],
    ["month", t("home.range.month")],
    ["year", t("home.range.year")],
    ["all", t("home.range.all")],
  ];

  // The same facts and main action, on the hero card or on the plain intro without it.
  const foot = (
    <div className="foot">
      {info.model && (
        <span
          className="chip"
          title={info.viaGateway ? t("home.model.gateway") : t("home.model.direct")}
        >
          {info.model}
          {info.viaGateway && ` · ${t("home.model.viaGateway")}`}
        </span>
      )}
      <span className="chip">
        {info.policy?.signed === true
          ? t("home.policy.org", { v: info.policy.version })
          : t("home.policy.builtin")}
      </span>
      {project && <span className="chip">{project}</span>}
      <button
        type="button"
        className="cta"
        onClick={hasProject ? onOpenSession : onChooseWorkspace}
      >
        {hasProject ? t("home.cta.resume") : t("home.welcome.dir.pick")}
        <i>→</i>
      </button>
    </div>
  );

  return (
    <section className="view on">
      <div className="wrap">
        <div className="row">
          <h1>{t("home.range.today")}</h1>
          <span className="sub clip">
            {today}
            {project && ` · ${project}`}
          </span>
        </div>

        <div className={hasProject ? "home-stage joined" : "home-stage"}>
          {heroCard !== undefined ? (
            <HeroCard
              card={heroCard}
              look={look}
              onLook={onLook}
              editing={editing}
              onEditing={setEditing}
              customArt={customArt}
              onImportArt={onImportArt}
              onRemoveArt={onRemoveArt}
            >
              {foot}
            </HeroCard>
          ) : (
            <div className="intro">
              <div>
                <h2>{hasProject ? t("home.intro.resume") : t("home.intro.start")}</h2>
                <p>{hasProject ? t("home.intro.sub.ready") : t("home.intro.sub")}</p>
              </div>
              {foot}
            </div>
          )}

          {hasProject && (
            <div className="home-prompt">
              <textarea
                rows={2}
                value={promptDraft}
                placeholder={t("home.prompt.ph")}
                aria-label={t("home.prompt.ph")}
                onChange={(event) => setPromptDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    submitHomePrompt();
                  }
                }}
              />
              <div className="home-prompt-bar">
                <button
                  type="button"
                  className="btn primary"
                  disabled={promptDraft.trim() === ""}
                  onClick={submitHomePrompt}
                >
                  {t("home.prompt.send")}
                </button>
              </div>
            </div>
          )}
        </div>

        <Welcome
          info={info}
          onSettings={onSettings}
          onChooseWorkspace={onChooseWorkspace}
          onTry={onTry}
        />

        <div className="quick">
          <button type="button" onClick={hasProject ? onNewSession : onChooseWorkspace}>
            <Icon name="plus" size={18} />
            {t("home.quick.new")}
          </button>
          <button type="button" onClick={onChooseWorkspace}>
            <Icon name="folder" size={18} />
            {hasProject ? t("home.quick.switch") : t("home.quick.open")}
            <kbd>Ctrl+O</kbd>
          </button>
          <button type="button" onClick={() => setAudit(true)}>
            <Icon name="clock" size={18} />
            {t("home.audit.h")}
          </button>
          {heroCard !== undefined ? (
            <button type="button" onClick={() => setEditing(true)}>
              <Icon name="pen" size={18} />
              {t("home.quick.editCard")}
            </button>
          ) : (
            <button type="button" onClick={onMarket}>
              <Icon name="grid" size={18} />
              {t("nav.market")}
            </button>
          )}
          <button type="button" onClick={onAppearance}>
            <Icon name="palette" size={18} />
            {t("appearance.title")}
          </button>
        </div>

        <div className="sect">{t("home.overview")}</div>
        <div className="grid">
          <div className="card">
            <h5>
              {t("home.usage.h")}
              <span className="range-tabs" role="tablist" aria-label={t("home.usage.range")}>
                {RANGES.map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={range === key}
                    onClick={() => setRange(key)}
                  >
                    {label}
                  </button>
                ))}
              </span>
            </h5>
            <Fit className="big">
              {amount}
              <small>{unit}</small>
            </Fit>
            <div className="meta">
              {t("home.usage.io", {
                input: shown.inputTokens.toLocaleString(locale),
                output: shown.outputTokens.toLocaleString(locale),
              })}
            </div>
            <div className="meta">{t("home.usage.cache", { n: cacheRate })}</div>
          </div>
          <div className="card">
            <h5>{t("home.decisions.h")}</h5>
            <div className="ring">
              <DecisionRing
                parts={[
                  [allowed, "var(--ok)"],
                  [asked, "var(--warn)"],
                  [denied, "var(--danger)"],
                ]}
              />
              <div className="legend">
                <span>
                  <b>{allowed}</b>
                  {t("perm.eff.allow")}
                </span>
                <span>
                  <b>{asked}</b>
                  {t("perm.eff.ask")}
                </span>
                <span>
                  <b>{denied}</b>
                  {t("perm.eff.deny")}
                </span>
              </div>
            </div>
          </div>
          <div className="card">
            <h5>
              {t("home.pending.h")}
              {stats.pending > 0 && <span>{stats.pending}</span>}
            </h5>
            <div className="list">
              {stats.pending > 0 ? (
                <button
                  type="button"
                  className="btn"
                  style={{ justifySelf: "start" }}
                  onClick={onOpenSession}
                >
                  {t("home.pending.waiting", { n: stats.pending })}
                </button>
              ) : (
                <div>{t("home.pending.none")}</div>
              )}
            </div>
          </div>
          <div className="card">
            <h5>{t("home.policy.h")}</h5>
            <div className="list">
              <div>
                <span className="tag ok">{t("perm.eff.allow")}</span>
                <span className="clip">{t("home.policy.allow")}</span>
              </div>
              <div>
                <span className="tag ask">{t("perm.eff.ask")}</span>
                <span className="clip">{t("home.policy.ask")}</span>
              </div>
              <div>
                <span className="tag deny">{t("perm.eff.deny")}</span>
                <span className="clip">{t("home.policy.deny")}</span>
              </div>
            </div>
            <div className="meta">
              {info.policy?.signed === true
                ? t("home.policy.org.verified", { v: info.policy.version })
                : t("home.policy.builtin")}
            </div>
          </div>
          <RunnerTasks auth={auth} onOpenImported={onOpenImported} />
        </div>
      </div>
      {audit && <AuditView onClose={() => setAudit(false)} />}
    </section>
  );
}
