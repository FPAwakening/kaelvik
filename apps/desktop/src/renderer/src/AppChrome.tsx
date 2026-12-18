/**
 * The window's chrome: the top bar (command palette, policy and update
 * pills, appearance) and the account card pinned under the sidebar.
 */
import type { AppInfo, AuthState } from "../../shared.js";
import { Icon } from "./Icon.js";
import { useT } from "./i18n.js";

export function AppBar({
  info,
  onPalette,
  onAppearance,
}: {
  info: AppInfo;
  onPalette: () => void;
  onAppearance: () => void;
}) {
  const t = useT();
  return (
    <header className="bar">
      <button
        type="button"
        className="omni"
        aria-label={t("app.omni.aria")}
        title={t("app.omni.aria")}
        onClick={onPalette}
      >
        <span className="dim">{t("app.omni.ph")}</span>
        <kbd>Ctrl K</kbd>
      </button>
      <span className="pill" title={info.policy?.error ?? undefined}>
        <span className="dot" />
        {info.policy?.signed !== true
          ? t("home.policy.builtin")
          : info.policy.degraded === true
            ? t("home.policy.degraded", { v: info.policy.version })
            : t("home.policy.org", { v: info.policy.version })}
      </span>
      {info.policy?.recordSessions === true && (
        <span className="pill recording" title={t("app.recording.title")}>
          {t("app.recording")}
        </span>
      )}
      <span className="pill" title={t("app.version.title")}>
        v{info.version}
      </span>
      {info.updateReady !== undefined && (
        <span className="pill update" title={t("app.update.title", { v: info.updateReady })}>
          {t("app.update", { v: info.updateReady })}
        </span>
      )}
      <button
        type="button"
        className="icon-btn"
        aria-label={t("app.appearance.aria")}
        title={t("appearance.title")}
        onClick={onAppearance}
      >
        <Icon name="palette" size={16} />
      </button>
    </header>
  );
}

export function AccountCard({ auth }: { auth: AuthState }) {
  const t = useT();
  if (!auth.available) return null;
  return (
    <div className="account">
      {auth.user !== undefined ? (
        <>
          <span
            className="who"
            title={t("app.account.who", { name: auth.user.name, login: auth.user.login })}
          >
            <b>{auth.user.name}</b>
            <small title={t("app.account.audit")}>
              {auth.user.role === "admin" ? t("app.account.admin") : t("app.account.member")}
              {t("app.account.reported")}
            </small>
          </span>
          <button type="button" className="btn" onClick={() => void window.kaelvik.signOut()}>
            {t("app.account.signOut")}
          </button>
        </>
      ) : auth.signIn !== undefined ? (
        <div className="signin">
          {auth.signIn.userCode === "" ? (
            <small>{t("app.signin.browser")}</small>
          ) : (
            <>
              <small>{t("app.signin.code")}</small>
              <code>{auth.signIn.userCode}</code>
            </>
          )}
          <div className="actions">
            <button
              type="button"
              className="btn primary"
              onClick={() => void window.kaelvik.openSignInPage()}
            >
              {t("app.signin.open")}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => void window.kaelvik.cancelSignIn()}
            >
              {t("common.cancel")}
            </button>
          </div>
        </div>
      ) : (
        <>
          <span className="who">
            <small>{auth.error ?? t("app.signin.hint")}</small>
          </span>
          <button
            type="button"
            className="btn primary"
            onClick={() => void window.kaelvik.signIn()}
          >
            {t("app.signin")}
          </button>
        </>
      )}
    </div>
  );
}
