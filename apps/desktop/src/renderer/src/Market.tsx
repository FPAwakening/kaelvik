import type { LocalText } from "@kaelvik/extensions";
import { localText } from "@kaelvik/extensions/local";
import type { MessageKey } from "@kaelvik/i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  InstalledView,
  MarketDetails,
  MarketItem,
  MarketResult,
  MarketState,
} from "../../shared.js";
import { Icon } from "./Icon.js";
import { useLocale, useT } from "./i18n.js";
import { MarketSources } from "./MarketSources.js";

type ExtensionTypeName = keyof MarketState["points"];

type Tab = "browse" | "installed" | "sources";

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
  sop: "ext.point.sop",
};
const POINT_NOTE: Record<ExtensionTypeName, MessageKey> = {
  "hero-card": "ext.point.heroCard.note",
  theme: "ext.point.theme.note",
  skill: "ext.point.skill.note",
  mcp: "ext.point.mcp.note",
  sop: "ext.point.sop.note",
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
export function Market({ onChanged }: { onChanged: () => void }) {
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
  const [busy, setBusy] = useState<string>();
  const [notice, setNotice] = useState<{ ok: boolean; text: string }>();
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

  const verified = details && !("error" in details) ? details : undefined;
  const points = state.points;
  const kinds = (Object.keys(points) as ExtensionTypeName[]).filter(
    (type) => state.types === undefined || state.types.includes(type),
  );
  const installedOf = (id: string, source: string) =>
    state.installed.find((item) => item.id === id && item.source === source);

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
          onClick={() =>
            void act(key, () => window.kaelvik.marketUninstall(item.id), t("market.done.uninstall"))
          }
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
              ["sources", t("market.tab.sources")],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          ))}
        </div>

        {tab === "browse" && (
          <>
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
            {problems.map((problem) => (
              <div className="market-banner warn" key={problem.source}>
                {t("market.problem", { source: problem.source, message: problem.message })}
              </div>
            ))}

            {open !== undefined && (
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
              {shown.map((item) => (
                <div
                  className="card ext-card"
                  key={`${item.source.id}/${item.id}`}
                  data-id={item.id}
                  data-source={item.source.id}
                >
                  <button type="button" className="ext-open" onClick={() => void show(item)}>
                    <span className="row">
                      <b className="clip">{text(item.name)}</b>
                      <span className="tag">{t(POINT_LABEL[item.type])}</span>
                    </span>
                    <span className="sub ext-text" title={text(item.description)}>
                      {text(item.description)}
                    </span>
                    <span className="meta">
                      {item.author ?? t("market.anonymous")} · v{item.version}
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
            {!loading && shown.length === 0 && (
              <p className="sub market-empty">
                {items.length === 0 ? t("market.empty.catalog") : t("market.empty.filter")}
              </p>
            )}
          </>
        )}

        {tab === "installed" && (
          <div className="card market-list">
            {state.installed.length === 0 && <p className="sub">{t("market.installed.empty")}</p>}
            {state.installed.map((item) => {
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
