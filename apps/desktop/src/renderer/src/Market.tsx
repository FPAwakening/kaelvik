import type { LocalText } from "@kaelvik/extensions";
import { localText } from "@kaelvik/extensions/local";
import { MESSAGES, type MessageKey } from "@kaelvik/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  Attachment,
  InstalledView,
  MarketDetails,
  MarketItem,
  MarketResult,
  MarketState,
} from "../../shared.js";
import { HoronPanel } from "./HoronPanel.js";
import { Icon } from "./Icon.js";
import { useLocale, useT } from "./i18n.js";
import { MagpiePanel } from "./MagpiePanel.js";
import { MarketAuthor } from "./MarketAuthor.js";
import { MarketDeveloper } from "./MarketDeveloper.js";
import { MarketSessionRuntime } from "./MarketSessionRuntime.js";
import { MarketSources } from "./MarketSources.js";

type ExtensionTypeName = keyof MarketState["points"];

type Tab = "browse" | "installed" | "updates" | "logs" | "author" | "sources" | "developer";

const STATUS: Record<InstalledView["status"], [label: MessageKey, tone: string]> = {
  active: ["market.status.active", "ok"],
  disabled: ["market.status.disabled", ""],
  blocked: ["market.status.blocked", "deny"],
  reserved: ["market.status.reserved", "ask"],
  broken: ["market.status.broken", "deny"],
};

const POINT_LABEL: Record<ExtensionTypeName, MessageKey> = {
  "hero-card": "ext.point.heroCard",
  theme: "ext.point.theme",
  skill: "ext.point.skill",
  mcp: "ext.point.mcp",
  integration: "ext.point.integration",
  sop: "ext.point.sop",
  hook: "ext.point.hook",
  subagent: "ext.point.subagent",
};
const POINT_NOTE: Record<ExtensionTypeName, MessageKey> = {
  "hero-card": "ext.point.heroCard.note",
  theme: "ext.point.theme.note",
  skill: "ext.point.skill.note",
  mcp: "ext.point.mcp.note",
  integration: "ext.point.integration.note",
  sop: "ext.point.sop.note",
  hook: "ext.point.hook.note",
  subagent: "ext.point.subagent.note",
};

function size(bytes: number | undefined): string {
  if (bytes === undefined) return "";
  return bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * Browses the configured markets, shows a listing's verified manifest, and
 * installs, enables, disables, updates and removes extensions. Every package
 * is checked against its signature and hashes in the main process before
 * anything is written; this page only shows what that check said.
 */
export function Market({
  onChanged,
  onOpenSession,
  onHoronReference,
  sessionId,
  sessionLabel,
}: {
  onChanged: () => void;
  onOpenSession: (id: string) => void;
  onHoronReference: (id: string, item: Attachment) => boolean;
  sessionId?: string | undefined;
  sessionLabel?: string | undefined;
}) {
  const t = useT();
  const locale = useLocale();
  const [tab, setTab] = useState<Tab>("browse");
  const [state, setState] = useState<MarketState>();
  const [items, setItems] = useState<MarketItem[]>([]);
  const [problems, setProblems] = useState<{ source: string; message: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"all" | ExtensionTypeName>("all");
  const [open, setOpen] = useState<MarketItem>();
  const [details, setDetails] = useState<MarketDetails | { error: string }>();
  const [managed, setManaged] = useState("");
  const [removing, setRemoving] = useState(false);
  const [status, setStatus] = useState("all");
  const [filter, setFilter] = useState("");
  const [busy, setBusy] = useState<string>();
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();
  const reloadState = () =>
    void window.kaelvik
      .marketState()
      .then(setState)
      .catch(() => undefined);
  const request = useRef(0);
  const selection = useRef(0);

  const refresh = useCallback(async () => {
    const current = ++request.current;
    setLoading(true);
    try {
      const next = await window.kaelvik.marketState();
      if (request.current !== current) return;
      setState(next);
      const catalog = await window.kaelvik.marketCatalog();
      if (request.current !== current) return;
      setItems(catalog.items);
      setProblems(catalog.problems);
    } catch {
      if (request.current === current)
        setNotice({ ok: false, text: t("market.source.unavailable") });
    } finally {
      if (request.current === current) setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const act = async (key: string, work: () => Promise<MarketResult>, done: string) => {
    setBusy(key);
    setNotice(undefined);
    const result = await work().catch(() => ({ error: t("market.source.unavailable") }));
    setBusy(undefined);
    if ("error" in result) {
      setNotice({ ok: false, text: result.error });
      return false;
    }
    selection.current++;
    setOpen(undefined);
    setState(result.state);
    setRemoving(false);
    if (!result.state.installed.some((i) => i.id === managed)) setManaged("");
    setNotice({ ok: true, text: done });
    onChanged();
    setItems([]);
    setProblems([]);
    void refresh();
    return true;
  };

  const show = async (item: MarketItem) => {
    const current = ++selection.current;
    setOpen(item);
    requestAnimationFrame(() =>
      document.querySelector(".market-detail")?.scrollIntoView({ block: "nearest" }),
    );
    setDetails(undefined);
    const detail = await window.kaelvik
      .marketDetails(item.source.id, item.id, item.sha256)
      .catch(() => ({ error: t("market.source.unavailable") }));
    if (current === selection.current) setDetails(detail);
  };

  // Package text comes per locale: what the person reads is what they search.
  const text = useCallback(
    (value: LocalText | undefined) => (value === undefined ? "" : localText(value, locale)),
    [locale],
  );

  const shown = useMemo(() => {
    const term = query.trim().toLowerCase();
    return items.filter(
      (item) =>
        (kind === "all" || item.type === kind) &&
        (term === "" ||
          [
            text(item.name),
            item.id,
            text(item.description),
            item.author ?? "",
            ...(item.tags ?? []),
          ].some((entry) => entry.toLowerCase().includes(term))),
    );
  }, [items, query, kind, text]);

  if (state === undefined) {
    return (
      <section className="view on market">
        <div className="wrap">
          <h1>{t("nav.market")}</h1>
          <p className="sub" style={{ marginTop: 12 }}>
            {notice?.text ?? t("common.loading")}
          </p>
          {!loading && (
            <button type="button" className="btn" onClick={() => void refresh()}>
              {t("home.runner.refresh")}
            </button>
          )}
        </div>
      </section>
    );
  }

  const selected = state.installed.find((i) => i.id === managed);
  const updates = items.filter((item) => item.updatable);
  const matching = state.installed.filter(
    (i) =>
      (status === "all" || i.status === status) &&
      `${text(i.name)} ${i.id} ${i.author ?? ""}`
        .toLowerCase()
        .includes(filter.trim().toLowerCase()),
  );
  const logs = (state.logs ?? []).filter((e) => !managed || e.target.split("@")[0] === managed);
  const logList = (
    <div className="card market-list market-activity">
      {logs.length === 0 && <p className="sub">{t("market.noLogs")}</p>}
      {logs.map((e) => {
        const key = `market.log.${e.action}` as MessageKey;
        return (
          <div key={`${e.at}-${e.target}-${e.action}`} className="ext-row">
            <span className="sub">{new Date(e.at).toLocaleString(locale)}</span>
            <b>{e.target}</b>
            {e.message && <span className="sub">{e.message}</span>}
            <span
              className={
                e.action === "failed" || e.action === "testFailed" || e.action === "rejected"
                  ? "tag deny"
                  : "tag"
              }
            >
              {t(Object.hasOwn(MESSAGES[locale], key) ? key : "market.log.other")}
            </span>
          </div>
        );
      })}
    </div>
  );
  const manage = (id: string) => {
    setManaged(id);
    setRemoving(false);
    setTab("installed");
    setNotice(undefined);
    reloadState();
    requestAnimationFrame(() =>
      document.querySelector(".market-tabs")?.scrollIntoView({ block: "start" }),
    );
  };
  const verified = details && !("error" in details) ? details : undefined;
  const points = state.points;
  const kinds = (Object.keys(points) as ExtensionTypeName[]).filter(
    (type) => state.types === undefined || state.types.includes(type),
  );
  const installedOf = (id: string, source: string) =>
    state.installed.find((item) => item.id === id && item.source === source);

  const cardVersion = (item: MarketItem) => {
    const installed = installedOf(item.id, item.source.id)?.version;
    return installed && installed !== item.version
      ? t("market.card.versions", { installed, catalog: item.version })
      : `v${item.version}`;
  };

  const actions = (item: {
    id: string;
    sha256: string;
    source: { id: string };
    blocked?: string;
    updatable?: boolean;
  }) => {
    const mine = installedOf(item.id, item.source.id);
    const key = `${item.source.id}/${item.id}`;
    if (mine === undefined) {
      return (
        <button
          type="button"
          className="btn primary"
          disabled={busy !== undefined || item.blocked !== undefined || state.disabled}
          title={item.blocked}
          onClick={() =>
            void act(
              key,
              () => window.kaelvik.marketInstall(item.source.id, item.id, item.sha256),
              t("market.done.install"),
            )
          }
        >
          {busy === key ? t("market.busy.install") : t("market.action.install")}
        </button>
      );
    }
    return (
      <>
        {managed !== mine.id && (
          <button type="button" className="btn ext-manage" onClick={() => manage(mine.id)}>
            {t(mine.type === "integration" ? "market.configure" : "market.manage")}
          </button>
        )}
        {item.updatable && (
          <button
            type="button"
            className="btn primary"
            disabled={busy !== undefined}
            onClick={() =>
              void act(
                key,
                () => window.kaelvik.marketUpdate(item.id, item.sha256),
                t("market.done.update"),
              )
            }
          >
            {busy === key ? t("market.busy.update") : t("market.action.update")}
          </button>
        )}
        {mine.previousVersion && (
          <button
            type="button"
            className="btn market-rollback"
            disabled={busy !== undefined || state.disabled || mine.status === "blocked"}
            onClick={() =>
              void act(
                key,
                () => window.kaelvik.marketRollback(item.id),
                t("market.done.rollback", { version: mine.previousVersion ?? "" }),
              )
            }
          >
            {t("market.action.rollback", { version: mine.previousVersion })}
          </button>
        )}
        {mine.status !== "broken" && (
          <button
            type="button"
            className="btn"
            disabled={busy !== undefined || (!mine.enabled && mine.status === "blocked")}
            onClick={() =>
              void act(
                key,
                () => window.kaelvik.marketSetEnabled(item.id, !mine.enabled),
                mine.enabled ? t("market.done.disable") : t("market.done.enable"),
              )
            }
          >
            {mine.enabled ? t("market.action.disable") : t("market.action.enable")}
          </button>
        )}
        <button
          type="button"
          className="btn"
          disabled={busy !== undefined}
          onClick={() => {
            if (mine.type === "integration" && !removing) {
              manage(item.id);
              setRemoving(true);
              return;
            }
            void act(
              key,
              () => window.kaelvik.marketUninstall(item.id),
              t("market.done.uninstall"),
            );
          }}
        >
          {t("market.action.uninstall")}
        </button>
      </>
    );
  };

  const badge = (item: MarketItem) => {
    const mine = installedOf(item.id, item.source.id);
    // A blocker's sentence is far longer than a tag may carry: the tag stays
    // the short status and the reason wraps on a line of its own.
    if (item.blocked !== undefined)
      return (
        <>
          <span className="tag deny">{t("market.status.blocked")}</span>
          <span className="ext-reason">{item.blocked}</span>
        </>
      );
    if (mine === undefined) return null;
    if (item.updatable)
      return <span className="tag ask">{t("market.updatable", { v: item.version })}</span>;
    const [label, tone] = STATUS[mine.status];
    return <span className={`tag ${tone}`}>{t(label)}</span>;
  };

  return (
    <section className="view on market">
      <div className="wrap">
        <div className="row">
          <h1>{t("nav.market")}</h1>
          <span className="sub clip">{t("market.sub")}</span>
          <button
            type="button"
            className="btn end"
            disabled={loading || !!busy}
            onClick={() => {
              setNotice(undefined);
              setOpen(undefined);
              void refresh();
            }}
          >
            {loading ? t("home.runner.refreshing") : t("home.runner.refresh")}
          </button>
        </div>

        {state.disabled && <div className="market-banner deny">{t("market.disabled")}</div>}
        {!state.disabled && state.managed && (
          <div className="market-banner">
            {state.types !== undefined ? t("market.managed.types") : t("market.managed")}
          </div>
        )}
        {notice !== undefined && (
          <div className={`market-banner ${notice.ok ? "ok" : "deny"}`} role="status">
            {notice.text}
          </div>
        )}

        <div className="market-tabs" role="tablist">
          {(
            [
              ["browse", t("market.tab.browse")],
              ["installed", t("market.tab.installed", { n: state.installed.length })],
              ["updates", t("market.updates", { n: updates.length })],
              ["logs", t("market.logs")],
              ["author", t("market.tab.author")],
              ["developer", t("market.dev.title")],
              ["sources", t("market.tab.sources")],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              data-tab={id}
              role="tab"
              aria-selected={tab === id}
              onClick={() => {
                setTab(id);
                setManaged("");
                setRemoving(false);
                setNotice(undefined);
                if (id === "logs" || id === "installed") reloadState();
              }}
            >
              {label}
            </button>
          ))}
        </div>

        <div hidden={tab !== "author"}>
          <MarketAuthor />
        </div>
        {tab === "developer" && <MarketDeveloper />}
        {(tab === "browse" || tab === "updates") && (
          <>
            {tab === "browse" && (
              <div className="market-bar">
                <input
                  className="market-search"
                  placeholder={t("market.search.ph")}
                  aria-label={t("market.search.aria")}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
                <div className="opts">
                  <button
                    type="button"
                    className="opt"
                    aria-pressed={kind === "all"}
                    onClick={() => setKind("all")}
                  >
                    {t("home.range.all")}
                  </button>
                  {kinds.map((type) => (
                    <button
                      type="button"
                      className="opt"
                      key={type}
                      aria-pressed={kind === type}
                      onClick={() => setKind(type)}
                    >
                      {t(POINT_LABEL[type])}
                    </button>
                  ))}
                </div>
              </div>
            )}
            {problems.map((problem) => (
              <div className="market-banner warn" key={problem.source}>
                {t("market.problem", { source: problem.source, message: problem.message })}
              </div>
            ))}

            {open !== undefined && (tab === "browse" || open.updatable) && (
              <section
                className="card market-detail"
                aria-label={t("market.detail.aria", {
                  name: text(verified?.name ?? open.name),
                })}
              >
                <div className="row">
                  <h2>{text(verified?.name ?? open.name)}</h2>
                  <span className="tag">{t(POINT_LABEL[verified?.type ?? open.type])}</span>
                  <span className="sub">v{verified?.version ?? open.version}</span>
                  <button
                    type="button"
                    className="icon-btn end"
                    aria-label={t("market.detail.close")}
                    onClick={() => setOpen(undefined)}
                  >
                    <Icon name="x" size={12} />
                  </button>
                </div>
                <p>{text(verified?.description ?? open.description)}</p>
                <p className="sub">{t(POINT_NOTE[verified?.type ?? open.type])}</p>
                {details === undefined && <p className="sub">{t("market.detail.checking")}</p>}
                {details !== undefined && "error" in details && (
                  <p className="sub warn">{t("market.detail.failed", { error: details.error })}</p>
                )}
                {details !== undefined && !("error" in details) && (
                  <dl className="market-facts">
                    <dt>{t("market.fact.author")}</dt>
                    <dd>{details.author}</dd>
                    <dt>{t("market.fact.source")}</dt>
                    <dd>{open.source.name}</dd>
                    <dt>{t("market.fact.signature")}</dt>
                    <dd>
                      <span className="tag ok">{t("market.fact.verified")}</span> Ed25519 ·{" "}
                      {details.keyId}
                      {details.fingerprint && (
                        <code className="market-signature">SHA-256: {details.fingerprint}</code>
                      )}
                    </dd>
                    <dt>{t("market.fact.perms")}</dt>
                    <dd>
                      {details.permissions.map((permission) => (
                        <div key={permission.id}>{permission.text}</div>
                      ))}
                    </dd>
                    <dt>{t("market.fact.compat")}</dt>
                    <dd>Kaelvik {details.engines}</dd>
                    <dt>{t("market.fact.contents")}</dt>
                    <dd>
                      {t("market.fact.files", { n: details.files })} · {size(details.size)}
                      {details.license !== undefined && ` · ${details.license}`}
                    </dd>
                  </dl>
                )}
                <div className="row">{actions(open)}</div>
              </section>
            )}

            <div className="market-grid">
              {(tab === "updates" ? updates : shown).map((item) => (
                <div
                  className="card ext-card"
                  key={`${item.source.id}/${item.id}`}
                  data-id={item.id}
                  data-source={item.source.id}
                >
                  <button type="button" className="ext-open" onClick={() => void show(item)}>
                    <span className="row">
                      <span className={`ext-symbol kind-${item.type}`}>
                        <Icon
                          size={19}
                          name={
                            item.type === "integration"
                              ? "globe"
                              : item.type === "theme"
                                ? "palette"
                                : item.type === "skill"
                                  ? "spark"
                                  : item.type === "mcp"
                                    ? "terminal"
                                    : "grid"
                          }
                        />
                      </span>
                      <b className="clip">{text(item.name)}</b>
                      <span className="tag">{t(POINT_LABEL[item.type])}</span>
                    </span>
                    <span className="sub ext-text" title={text(item.description)}>
                      {text(item.description)}
                    </span>
                    <span className="meta">
                      {item.author ?? t("market.anonymous")} · {cardVersion(item)}
                      {item.size !== undefined && ` · ${size(item.size)}`}
                      {state.sources.length > 1 && ` · ${item.source.name}`}
                    </span>
                  </button>
                  <div className="row ext-actions">
                    {badge(item)}
                    {!points[item.type].available && (
                      <span className="tag ask">{t("market.status.reserved")}</span>
                    )}
                    <span className="end" />
                    {actions(item)}
                  </div>
                </div>
              ))}
            </div>
            {tab === "updates" && !loading && !updates.length && !problems.length && (
              <p className="sub market-empty">{t("market.noUpdates")}</p>
            )}
            {tab === "browse" && !loading && shown.length === 0 && (
              <p className="sub market-empty">
                {items.length === 0 ? t("market.empty.catalog") : t("market.empty.filter")}
              </p>
            )}
          </>
        )}

        {tab === "logs" && logList}
        {tab === "installed" && (
          <MarketSessionRuntime
            key={JSON.stringify([
              sessionId,
              selected?.id,
              state.disabled,
              state.sourceRevision,
              state.installed.map(({ id, version, status }) => [id, version, status]),
            ])}
            sessionId={sessionId}
            sessionLabel={sessionLabel}
            onOpenSession={onOpenSession}
            state={state}
            selected={selected}
          />
        )}
        {tab === "installed" && selected && (
          <section className="card market-detail installed-detail">
            <div className="row">
              <button
                type="button"
                className="icon-btn"
                aria-label={t("common.close")}
                onClick={() => manage("")}
              >
                <Icon name="left" />
              </button>
              <h2>{text(selected.name)}</h2>
              <span className="sub">v{selected.version}</span>
              <span className={`tag ${STATUS[selected.status][1]}`}>
                {t(STATUS[selected.status][0])}
              </span>
            </div>
            <p className="sub">{selected.reason ?? text(selected.description)}</p>
            {removing ? (
              <div className="market-banner warn">
                {t(selected.id === "kaelvik.magpie" ? "magpie.remove" : "horon.remove")}{" "}
                <button className="btn" type="button" onClick={() => setRemoving(false)}>
                  {t("common.cancel")}
                </button>
              </div>
            ) : (
              selected.type === "integration" &&
              selected.status === "active" &&
              (selected.id === "kaelvik.magpie" ? (
                <MagpiePanel changed={reloadState} />
              ) : selected.id === "kaelvik.horon-context" ? (
                <HoronPanel
                  key={`${sessionId}:${selected.version}`}
                  sessionId={sessionId}
                  sessionLabel={sessionLabel}
                  onReference={onHoronReference}
                />
              ) : null)
            )}
            <details className="ext-meta">
              <summary>
                {t("market.fact.perms")} · {t("market.fact.signature")}
              </summary>
              {selected.permissions?.map((p) => (
                <p key={p}>{p}</p>
              ))}
              <p className="sub">
                {selected.author} · {selected.source} · {selected.keyId}
              </p>
              <p className="sub">
                {t("market.installed.since", {
                  keyId: selected.keyId,
                  at: new Date(selected.installedAt).toLocaleString(locale),
                })}
              </p>
            </details>
            <details
              className="ext-meta"
              onToggle={(e) => {
                if (e.currentTarget.open) reloadState();
              }}
            >
              <summary>{t("market.logs")}</summary>
              {logList}
            </details>
            <div className="row ext-actions">
              {actions(
                items.find((i) => i.id === selected.id && i.source.id === selected.source) ?? {
                  id: selected.id,
                  source: { id: selected.source },
                  sha256: "",
                },
              )}
            </div>
          </section>
        )}
        {tab === "installed" && !selected && (
          <>
            <div className="market-bar">
              <input
                className="market-search"
                placeholder={t("market.search.ph")}
                aria-label={t("market.search.aria")}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
              <div className="opts">
                <button
                  className="opt"
                  aria-pressed={status === "all"}
                  type="button"
                  onClick={() => setStatus("all")}
                >
                  {t("home.range.all")}
                </button>
                {Object.keys(STATUS).map((s) => {
                  const count = state.installed.filter((i) => i.status === s).length;
                  return count || s === status ? (
                    <button
                      className="opt"
                      type="button"
                      key={s}
                      aria-pressed={s === status}
                      onClick={() => setStatus(s)}
                    >
                      {t(STATUS[s as InstalledView["status"]][0])} {count}
                    </button>
                  ) : null;
                })}
              </div>
            </div>
            <div className="card market-list">
              {state.installed.length === 0 && <p className="sub">{t("market.installed.empty")}</p>}
              {state.installed.length > 0 && !matching.length && (
                <p className="sub">{t("market.empty.filter")}</p>
              )}
              {matching.map((item) => {
                const [label, tone] = STATUS[item.status];
                const listed = items.find(
                  (entry) => entry.id === item.id && entry.source.id === item.source,
                );
                return (
                  <div className="ext-row" key={item.id} data-id={item.id}>
                    <b>{text(item.name)}</b>
                    <span className="tag">{t(POINT_LABEL[item.type])}</span>
                    <span className="sub">v{item.version}</span>
                    <span className={`tag ${tone}`} title={item.reason}>
                      {t(label)}
                    </span>
                    <span className="sub ext-desc" title={item.reason}>
                      {item.reason ??
                        t("market.installed.since", {
                          keyId: item.keyId,
                          at: new Date(item.installedAt).toLocaleDateString(locale),
                        })}
                    </span>
                    {actions({
                      id: item.id,
                      sha256: listed?.sha256 ?? "",
                      source: { id: item.source },
                      updatable: listed?.updatable ?? false,
                    })}
                  </div>
                );
              })}
            </div>
          </>
        )}

        {tab === "sources" && (
          <MarketSources
            key={state.sourceRevision}
            state={state}
            busy={busy !== undefined}
            save={(sources, token, done) =>
              act(
                "sources",
                () => window.kaelvik.marketSaveSources(sources, state.sourceRevision, token),
                done,
              )
            }
          />
        )}
      </div>
    </section>
  );
}
