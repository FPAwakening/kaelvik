import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BrowserPaneInfo } from "../../shared.js";
import { watchBrowserBounds } from "./browserBounds.js";
import { Icon } from "./Icon.js";
import { useT } from "./i18n.js";
import { localServices } from "./localServices.js";
import { onOverlay, overlayOpen } from "./overlay.js";

export type BrowserRequest = { url: string | undefined };

// Remember a pinned human tab, never its address or page content.
const selected = new Map<string, string>();

export function BrowserPreview({
  sessionId,
  busy,
  jobIds,
  onClose,
  request,
  wide,
  onToggleWide,
}: {
  sessionId: string | undefined;
  busy: boolean;
  jobIds: string;
  onClose: () => void;
  request: BrowserRequest | undefined;
  wide?: boolean;
  onToggleWide?: (() => void) | undefined;
}) {
  const t = useT();
  const [info, setInfo] = useState<BrowserPaneInfo>();
  const [more, setMore] = useState(false);
  const [draft, setDraft] = useState<string>();
  const [navigation, setNavigation] = useState<{
    input: string;
    error?: string;
    blocked?: boolean | undefined;
  }>();
  const address = useRef<HTMLInputElement>(null);
  const pending = useRef(0);
  const requested = useRef<{ tab: string; url: string } | undefined>(undefined);
  const [dismissed, setDismissed] = useState<string>();
  const focusAddress = useCallback(() => {
    setMore(false);
    // The pane may have just been opened by the same keystroke that asked for
    // focus, so the address bar is not mounted yet; a frame later it is.
    requestAnimationFrame(() => {
      address.current?.focus();
      address.current?.select();
    });
  }, []);
  /** Set while the shown page's file chooser is open, waiting on the person's pick. */
  const [fileWant, setFileWant] = useState<{ nodeId: number; mode: string }>();
  useEffect(() => window.kaelvik.onBrowserFileWant(setFileWant), []);
  /** The find bar: the toolbar's search button opens it; a miss turns the input amber. */
  const [findOpen, setFindOpen] = useState(false);
  const focusFind = useCallback((input: HTMLInputElement | null) => input?.focus(), []);
  const [findMiss, setFindMiss] = useState(false);
  /** The tab on screen; empty follows whatever the agent is working in. */
  const [viewing, setViewing] = useState(() => (sessionId ? (selected.get(sessionId) ?? "") : ""));
  const [notice, setNotice] = useState<string>();
  const [history, setHistory] = useState<{ url: string; title: string; at: number }[]>([]);
  const [services, setServices] = useState<string[]>([]);
  const frame = useRef<HTMLDivElement>(null);
  const snapshot = useRef(0);
  const shownTab = viewing === "" ? undefined : viewing;
  const refresh = useCallback(async () => {
    const ticket = ++snapshot.current;
    const res = await window.kaelvik.browserInfo(shownTab, sessionId);
    if (ticket !== snapshot.current) return;
    setInfo(res.ok ? res : undefined);
    if (!res.ok && shownTab !== undefined) {
      if (sessionId) selected.delete(sessionId);
      setViewing("");
      setNotice(t("panel.preview.tabClosed"));
    }
  }, [shownTab, sessionId, t]);
  useEffect(() => {
    const stop = window.kaelvik.onBrowserChanged((event) => {
      if (event.sessionId === sessionId) void refresh();
    });
    return () => {
      snapshot.current++;
      stop();
    };
  }, [refresh, sessionId]);
  useEffect(() => {
    void busy;
    void refresh();
  }, [busy, refresh]);

  const reset = () => {
    pending.current++;
    setDraft(undefined);
    setNavigation(undefined);
    setNotice(undefined);
  };
  const switchTab = (id: string) => {
    reset();
    if (sessionId) {
      selected.delete(sessionId);
      if (id) selected.set(sessionId, id);
      if (selected.size > 8) selected.delete(selected.keys().next().value ?? "");
    }
    setFileWant(undefined);
    setFindOpen(false);
    setMore(false);
    setInfo(undefined);
    setViewing(id);
  };
  const navigate = useCallback(
    async (raw: string) => {
      const input = raw.trim();
      if (input === "") return;
      const ticket = ++pending.current;
      setDraft(undefined);
      setNotice(undefined);
      setNavigation({ input });
      setMore(false);
      try {
        const result = await window.kaelvik.browserNavigate(
          input,
          shownTab ?? info?.tabId,
          sessionId,
        );
        if (ticket !== pending.current) return;
        await refresh();
        if (ticket !== pending.current) return;
        setNavigation(
          result.ok
            ? undefined
            : { input, error: result.error ?? t("panel.preview.failed"), blocked: result.blocked },
        );
      } catch {
        if (ticket === pending.current) setNavigation({ input, error: t("panel.preview.failed") });
      }
    },
    [shownTab, sessionId, info?.tabId, refresh, t],
  );
  const handled = useRef<BrowserRequest | undefined>(undefined);
  useEffect(() => {
    const page = requested.current;
    if (page && page.tab === shownTab) {
      requested.current = undefined;
      void navigate(page.url);
    }
  }, [navigate, shownTab]);
  useEffect(() => {
    if (request === undefined || request === handled.current) return;
    handled.current = request;
    if (request.url === undefined) focusAddress();
    else void navigate(request.url);
  }, [request, navigate, focusAddress]);
  useEffect(() => window.kaelvik.onBrowserFocus(focusAddress), [focusAddress]);

  const shown = info?.url !== undefined && /^https?:\/\//i.test(info.url) ? info.url : "";
  const presenting = shown !== "" && navigation === undefined;
  const visibleTab = presenting ? info?.tabId : undefined;
  const active = info?.tabs.find((tab) => tab.active);
  const bound = active !== undefined && active.id === info?.tabId;
  const held = info?.handoff === "stale" || info?.handoff === "paused";
  const locked = busy && bound && !held;
  const popup = info?.popup;
  const popupKey = popup ? `${info?.tabId}:${info?.navId}:${popup}` : undefined;
  useEffect(() => {
    if (presenting) return;
    let valid = true;
    void window.kaelvik.browserHistory().then((res) => {
      if (valid && res.ok) setHistory(res.items);
    });
    return () => {
      valid = false;
    };
  }, [presenting]);
  useEffect(() => {
    if (presenting || !jobIds) {
      setServices([]);
      return;
    }
    let valid = true;
    void Promise.all(jobIds.split(",").map((id) => window.kaelvik.jobOutput(Number(id)))).then(
      (jobs) => {
        if (valid) setServices(localServices(jobs.map((job) => job?.output).join("\n")));
      },
    );
    return () => {
      valid = false;
    };
  }, [presenting, jobIds]);

  const overlaid = useSyncExternalStore(onOverlay, overlayOpen);
  useEffect(() => {
    const node = frame.current;
    if (visibleTab === undefined || overlaid || node === null) return;
    return watchBrowserBounds(node, sessionId, visibleTab);
  }, [visibleTab, sessionId, overlaid]);

  const go = async (where: "back" | "forward" | "reload") => {
    reset();
    const ticket = pending.current;
    const result = await window.kaelvik.browserAction(where, info?.tabId, sessionId);
    if (ticket !== pending.current) return;
    if (!result.ok) setNotice(t("panel.preview.failed"));
    await refresh();
  };
  const bind = async () => {
    if (!sessionId || !info || busy) return;
    const ticket = pending.current;
    const ok = await window.kaelvik.browserBindTab(sessionId, info.tabId, info.navId);
    if (ticket !== pending.current) return;
    if (ok) {
      switchTab("");
      if (!shownTab) await refresh();
    } else setNotice(t("panel.preview.failed"));
  };
  const takeOver = async () => {
    if (!sessionId || !info) return;
    const ticket = pending.current;
    const ok = await window.kaelvik.browserTakeOver(sessionId, info.tabId);
    if (ticket !== pending.current) return;
    if (ok) await refresh();
    else setNotice(t("panel.preview.failed"));
  };
  const hostOf = (url: string) => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  };
  /** Person-side tab and page actions the chrome buttons call. */
  const newTab = async (url?: string) => {
    const ticket = ++pending.current;
    const res = await window.kaelvik.browserTabNew(sessionId);
    if (ticket !== pending.current) return;
    if (!res.id) {
      setNotice(t("panel.preview.failed"));
      return;
    }
    if (url) requested.current = { tab: res.id, url };
    switchTab(res.id);
    if (!url) focusAddress();
  };
  const closeViewed = () => {
    if (!info) return;
    void window.kaelvik.browserTabClose(info.tabId).then((res) => {
      if (res.ok) switchTab("");
      else setNotice(t("panel.preview.failed"));
    });
  };
  const copyAddress = async (input: string) => {
    const copied = await window.kaelvik.copyText(input);
    setNotice(t(copied ? "panel.preview.copied" : "panel.preview.failed"));
  };
  const find = (text: string) =>
    void window.kaelvik
      .browserFind({ text, ...(visibleTab === undefined ? {} : { tab: visibleTab }) })
      .then((res) => setFindMiss(res.ok === true && res.found === false));
  const openExternal = () => void window.kaelvik.browserOpenExternal(visibleTab);
  const copyShot = () =>
    void window.kaelvik
      .browserCopyFrame(visibleTab)
      .then((res) => setNotice(res.ok ? t("panel.preview.copied") : t("panel.preview.failed")));
  return (
    <div
      className="browser-preview"
      aria-busy={info?.loading === true || (navigation !== undefined && !navigation.error)}
    >
      {info && (
        <div className="browser-tabbar">
          <select
            className="browser-tabs"
            value={viewing}
            aria-label={t("panel.preview.tabs")}
            title={t("panel.preview.tabs")}
            onChange={(event) => switchTab(event.target.value)}
          >
            <option value="">
              {t("panel.preview.activeTab")}
              {active?.title ? ` · ${active.title}` : ""}
            </option>
            {info.tabs.map((tab) => (
              <option key={tab.id} value={tab.id}>
                {tab.active ? `${t("panel.preview.agent")} · ` : ""}
                {tab.title || (tab.url === "about:blank" ? t("panel.preview.newTab") : tab.url)}
              </option>
            ))}
          </select>
          {bound && !held && presenting && (
            <button
              type="button"
              className="link-btn browser-takeover"
              onClick={() => void takeOver()}
            >
              {t("panel.preview.takeOver")}
            </button>
          )}
          {(!bound || held) && presenting && (
            <button
              type="button"
              className="link-btn browser-bind"
              disabled={busy || info.loading}
              onClick={() => void bind()}
            >
              {t("panel.preview.bind")}
            </button>
          )}
          <button
            type="button"
            className="icon-btn browser-add"
            aria-label={t("panel.preview.newTab")}
            title={t("panel.preview.newTab")}
            onClick={() => void newTab()}
          >
            <Icon name="plus" size={13} />
          </button>
          {(!bound || (!busy && info.tabs.length === 1)) && (
            <button
              type="button"
              className="icon-btn browser-close"
              aria-label={t("panel.preview.closeTab")}
              title={t("panel.preview.closeTab")}
              onClick={closeViewed}
            >
              <Icon name="x" size={13} />
            </button>
          )}
        </div>
      )}
      <div className="browser-bar">
        <button
          type="button"
          className="icon-btn"
          aria-label={t("panel.preview.back")}
          title={t("panel.preview.back")}
          disabled={locked || !info?.canBack}
          onClick={() => go("back")}
        >
          <Icon name="left" size={13} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={t("panel.preview.forward")}
          title={t("panel.preview.forward")}
          disabled={locked || !info?.canFwd}
          onClick={() => go("forward")}
        >
          <Icon name="right" size={13} />
        </button>
        <button
          type="button"
          className="icon-btn"
          aria-label={t("panel.preview.reload")}
          title={t("panel.preview.reload")}
          disabled={locked || !presenting}
          onClick={() => go("reload")}
        >
          <Icon name="refresh" size={13} />
        </button>
        {presenting && shown.startsWith("https://") && draft === undefined && (
          <span className="browser-lock" aria-hidden="true">
            <Icon name="lock" size={12} />
          </span>
        )}
        <input
          className="browser-address"
          ref={address}
          readOnly={locked}
          value={draft ?? navigation?.input ?? shown}
          placeholder={services[0] ?? t("panel.preview.homeAddress")}
          aria-label={t("panel.preview.address")}
          aria-invalid={navigation?.error !== undefined}
          inputMode="url"
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          onFocus={(event) => event.currentTarget.select()}
          onBlur={() => setDraft(undefined)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (!locked && event.key === "Enter" && event.currentTarget.value.trim() !== "") {
              void navigate(event.currentTarget.value);
              event.currentTarget.blur();
            } else if (event.key === "Escape") {
              event.preventDefault();
              if (draft !== undefined) setDraft(undefined);
              else if (navigation?.error !== undefined) setNavigation(undefined);
              else if (more) setMore(false);
              else onClose();
            }
          }}
        />
        <button
          type="button"
          className="icon-btn browser-more"
          aria-expanded={more}
          aria-label={t("panel.preview.more")}
          title={t("panel.preview.more")}
          onClick={() => setMore((was) => !was)}
        >
          •••
        </button>
        <div className="browser-actions" data-expanded={more}>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("panel.preview.find")}
            title={t("panel.preview.find")}
            disabled={locked || !presenting}
            onClick={() => setFindOpen((open) => !open)}
          >
            <Icon name="search" size={13} />
            <span>{t("panel.preview.find")}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("panel.preview.openExt")}
            title={t("panel.preview.openExt")}
            disabled={!presenting}
            onClick={openExternal}
          >
            <Icon name="open" size={13} />
            <span>{t("panel.preview.openExt")}</span>
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("panel.preview.copyShot")}
            title={t("panel.preview.copyShot")}
            disabled={!presenting}
            onClick={copyShot}
          >
            <Icon name="camera" size={13} />
            <span>{t("panel.preview.copyShot")}</span>
          </button>
          {onToggleWide !== undefined && (
            <button
              type="button"
              className="icon-btn browser-widen"
              aria-label={t(wide ? "panel.preview.narrow" : "panel.preview.widen")}
              title={t(wide ? "panel.preview.narrow" : "panel.preview.widen")}
              onClick={() => {
                setMore(false);
                onToggleWide();
              }}
            >
              <Icon name={wide ? "collapse" : "expand"} size={13} />
              <span>{t(wide ? "panel.preview.narrow" : "panel.preview.widen")}</span>
            </button>
          )}
          {info?.zoom !== undefined && info.zoom !== 1 && (
            <span className="browser-zoom" title={t("panel.preview.zoom")}>
              {Math.round(info.zoom * 100)}%
            </span>
          )}
        </div>
      </div>
      {info?.handoff && (
        <p className="sub browser-hint browser-handoff" role="status">
          {t(`panel.preview.${info.handoff}`)}
        </p>
      )}
      {navigation !== undefined &&
        (navigation.error === undefined ? (
          <p className="sub browser-hint" role="status">
            {t("panel.preview.loading")}
          </p>
        ) : (
          <div className="browser-error" role="alert">
            <span>{navigation.error}</span>
            <button
              type="button"
              className="btn"
              onClick={() =>
                navigation.blocked
                  ? void copyAddress(navigation.input)
                  : void navigate(navigation.input)
              }
            >
              {t(navigation.blocked ? "panel.preview.copyAddress" : "panel.preview.retry")}
            </button>
          </div>
        ))}
      {presenting && popup && popupKey !== dismissed && (
        <div className="browser-tabbar browser-popup">
          <span className="clip" title={hostOf(popup)}>
            {hostOf(popup)}
          </span>
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              setDismissed(popupKey);
              void newTab(popup);
            }}
          >
            {t("panel.preview.newPage")}
          </button>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("common.close")}
            onClick={() => setDismissed(popupKey)}
          >
            <Icon name="x" size={13} />
          </button>
        </div>
      )}
      {findOpen && (
        <div className="browser-find">
          <input
            className="browser-address"
            placeholder={t("panel.preview.find")}
            aria-label={t("panel.preview.find")}
            ref={focusFind}
            data-miss={findMiss || undefined}
            onChange={() => setFindMiss(false)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                find(event.currentTarget.value);
              } else if (event.key === "Escape") {
                find("");
                setFindOpen(false);
              }
            }}
          />
          {findMiss && <span className="browser-miss">{t("panel.preview.findMiss")}</span>}
        </div>
      )}
      <div ref={frame} className="browser-shot">
        {presenting ? null : (
          <div className="browser-home">
            <p className="sub browser-hint">{t("panel.preview.hint")}</p>
            {services.length > 0 && (
              <div className="browser-recent">
                <p className="sub">{t("panel.preview.services")}</p>
                {services.map((url) => (
                  <button
                    key={url}
                    type="button"
                    className="browser-visit"
                    title={url}
                    onClick={() => void navigate(url)}
                  >
                    <span className="browser-visit-title">{url}</span>
                    <Icon name="right" size={13} />
                  </button>
                ))}
              </div>
            )}
            {history.length > 0 && (
              <div className="browser-recent">
                <p className="sub">{t("panel.preview.recent")}</p>
                {history.map((visit) => (
                  <button
                    key={visit.url}
                    type="button"
                    className="browser-visit"
                    onClick={() => navigate(visit.url)}
                  >
                    <span className="browser-visit-title">{visit.title || visit.url}</span>
                    <span className="browser-visit-url">{hostOf(visit.url)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      {fileWant !== undefined && (
        <p className="sub browser-hint browser-file">
          {t("panel.preview.fileWant")}{" "}
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              const want = fileWant;
              void window.kaelvik
                .browserPickFile({ nodeId: want.nodeId })
                .then(() => setFileWant(undefined));
            }}
          >
            {t("panel.preview.pick")}
          </button>{" "}
          <button
            type="button"
            className="link-btn"
            onClick={() => {
              void window.kaelvik
                .browserDismissFile({ nodeId: fileWant.nodeId })
                .catch(() => undefined);
              setFileWant(undefined);
            }}
          >
            {t("common.cancel")}
          </button>
        </p>
      )}
      {(info?.downloads.length ?? 0) > 0 && (
        <p className="sub browser-hint">
          {t("panel.preview.downloaded")}:{" "}
          {[...new Set((info?.downloads ?? []).map((item) => item.file))].join(", ")}
        </p>
      )}
      {notice !== undefined && <p className="sub warn-out">{notice}</p>}
    </div>
  );
}
