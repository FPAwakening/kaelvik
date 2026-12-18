import { LOCALE_NAMES, LOCALES, type Locale } from "@kaelvik/i18n";
import type { SessionUser } from "@kaelvik/protocol";
import {
  theme as antdTheme,
  Button,
  ConfigProvider,
  Divider,
  Drawer,
  Dropdown,
  App as Feedback,
  Flex,
  Form,
  Input,
  type InputRef,
  Modal,
  Result,
  Spin,
  Tag,
  Tooltip,
  Typography,
} from "antd";
import enUS from "antd/locale/en_US";
import jaJP from "antd/locale/ja_JP";
import koKR from "antd/locale/ko_KR";
import zhCN from "antd/locale/zh_CN";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Approvals } from "./Approvals.js";
import { Audit } from "./Audit.js";
import { ApiFailure, api, type Capability } from "./api.js";
import { locale, onLocaleChange, setAdminLocale, t } from "./i18n.js";
import { BrandLogo, Icon } from "./icons.js";
import { Knowledge } from "./Knowledge.js";
import { Members } from "./Members.js";
import { Models } from "./Models.js";
import { GROUP_LABELS, navSections, type Page, pageFromSearch, pagesFor } from "./menu.js";
import { Overview } from "./Overview.js";
import { Procedures } from "./Procedures.js";
import { Projects } from "./Projects.js";
import { Reviews } from "./Reviews.js";
import { CAPABILITY_LABELS, Roles } from "./Roles.js";
import { Runner } from "./Runner.js";
import { useRead } from "./read.js";
import { SignIn } from "./SignIn.js";
import { Teams } from "./Teams.js";
import { Tickets } from "./Tickets.js";
import { Usage } from "./Usage.js";
import { SourceTag, UserAvatar } from "./ui.js";

async function readSession(signal: AbortSignal): Promise<SessionUser | null> {
  try {
    const me = await api.me(signal);
    if (!Array.isArray(me?.capabilities)) throw new Error(t("admin.session.unavailable"));
    return me;
  } catch (error) {
    if (error instanceof ApiFailure && error.status === 401) return null;
    throw error;
  }
}

const RAIL_KEY = "kaelvik.admin.collapsed";
const COMPACT = "(max-width: 1023px)";
const COMMAND_KEY = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘K" : "Ctrl+K";

function Navigation({
  compact,
  open,
  onClose,
  children,
}: {
  compact: boolean;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  if (!compact) return children;
  return (
    <Drawer
      placement="left"
      size="min(320px, 90vw)"
      title={t("admin.shell.navigation")}
      styles={{ body: { padding: 0 } }}
      open={open}
      onClose={onClose}
      destroyOnHidden
      focusable={{ trap: true, focusTriggerAfterClose: true }}
    >
      {children}
    </Drawer>
  );
}

const ANTD_LOCALE: Record<Locale, typeof zhCN> = {
  "zh-CN": zhCN,
  en: enUS,
  ja: jaJP,
  ko: koKR,
};

const THEME_KEY = "kaelvik.admin.theme";

function readInitialDark(): boolean {
  try {
    const stored = window.localStorage.getItem(THEME_KEY);
    if (stored === "dark") return true;
    if (stored === "light") return false;
  } catch {
    // Fallback to light executive theme.
  }
  return false;
}

function AccountDrawer({
  who,
  open,
  onClose,
  onSignOut,
}: {
  who: SessionUser;
  open: boolean;
  onClose: () => void;
  onSignOut: () => void;
}) {
  const { message } = Feedback.useApp();
  const [saving, setSaving] = useState(false);
  const [form] = Form.useForm<{ currentPassword: string; newPassword: string }>();

  return (
    <Drawer open={open} onClose={onClose} title={t("admin.shell.account")} size="min(420px, 100vw)">
      <Flex vertical gap={18}>
        <Flex align="center" gap={12}>
          <UserAvatar name={who.name} login={who.login} size={44} />
          <div>
            <div style={{ fontSize: 16, fontWeight: 700 }}>{who.name}</div>
            <Flex align="center" gap={6} style={{ marginTop: 2 }}>
              <Typography.Text type="secondary" style={{ fontFamily: "var(--adm-mono)" }}>
                @{who.login}
              </Typography.Text>
              <SourceTag provider={who.provider} />
            </Flex>
          </div>
        </Flex>

        {who.department !== undefined && who.department !== "" && (
          <Flex justify="space-between" align="center">
            <Typography.Text type="secondary">{t("admin.me.department")}</Typography.Text>
            <Tag color="cyan">{who.department}</Tag>
          </Flex>
        )}

        <div>
          <Typography.Text strong>{t("admin.shell.account.caps")}</Typography.Text>
          <Flex gap={6} wrap="wrap" style={{ marginTop: 8 }}>
            {who.capabilities.map((cap) => {
              const labelKey = CAPABILITY_LABELS[cap as Capability];
              return (
                <Tag key={cap} color="blue">
                  {labelKey !== undefined ? t(labelKey) : cap}
                </Tag>
              );
            })}
          </Flex>
        </div>

        {who.provider === "local" && (
          <>
            <Divider style={{ margin: "4px 0" }} />
            <div>
              <Typography.Text strong>{t("admin.shell.account.pwdTitle")}</Typography.Text>
              <Form
                form={form}
                layout="vertical"
                style={{ marginTop: 10 }}
                requiredMark={false}
                onFinish={async (values) => {
                  setSaving(true);
                  try {
                    await api.changeOwnPassword(values.currentPassword, values.newPassword);
                    message.success(t("admin.shell.account.pwdSaved"));
                    form.resetFields();
                  } catch (error) {
                    if (error instanceof ApiFailure && error.code === "wrong_password") {
                      message.error(t("admin.shell.account.pwdWrong"));
                    } else {
                      message.error((error as Error).message);
                    }
                  } finally {
                    setSaving(false);
                  }
                }}
              >
                <Form.Item
                  name="currentPassword"
                  label={t("admin.shell.account.pwdCurrent")}
                  rules={[{ required: true }]}
                >
                  <Input.Password autoComplete="current-password" />
                </Form.Item>
                <Form.Item
                  name="newPassword"
                  label={t("admin.shell.account.pwdNew")}
                  rules={[{ required: true, min: 8, message: t("admin.me.weakPwd") }]}
                >
                  <Input.Password autoComplete="new-password" />
                </Form.Item>
                <Button type="primary" htmlType="submit" loading={saving} block>
                  {t("admin.shell.account.pwdSave")}
                </Button>
              </Form>
            </div>
          </>
        )}

        <Divider style={{ margin: "4px 0" }} />
        <Button danger icon={<Icon name="logout" size={14} />} onClick={onSignOut}>
          {t("admin.app.signOut")}
        </Button>
      </Flex>
    </Drawer>
  );
}

export function App() {
  const [currentLocale, setCurrentLocale] = useState<Locale>(locale);
  const [dark, setDark] = useState<boolean>(readInitialDark);
  const [compact, setCompact] = useState(() => window.matchMedia(COMPACT).matches);
  const [navOpen, setNavOpen] = useState(false);
  const [railCollapsed, setRailCollapsed] = useState(() => {
    try {
      return window.localStorage.getItem(RAIL_KEY) === "true";
    } catch {
      return false;
    }
  });
  const collapsed = !compact && railCollapsed;
  const session = useRead(readSession);
  const who = session.data;
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const [page, setPage] = useState(() => pageFromSearch(window.location.search));

  const [cmdOpen, setCmdOpen] = useState(false);
  const [cmdQuery, setCmdQuery] = useState("");
  const [cmdIndex, setCmdIndex] = useState(0);
  const commandInput = useRef<InputRef>(null);
  const [accountOpen, setAccountOpen] = useState(false);

  useEffect(() => onLocaleChange(setCurrentLocale), []);

  useEffect(() => {
    document.documentElement.lang = currentLocale;
  }, [currentLocale]);

  useEffect(() => {
    const query = window.matchMedia(COMPACT);
    const resize = () => {
      setCompact(query.matches);
      setNavOpen(false);
    };
    query.addEventListener("change", resize);
    return () => query.removeEventListener("change", resize);
  }, []);

  useEffect(() => {
    const restore = () => {
      setPage(pageFromSearch(window.location.search));
      setNavOpen(false);
      setCmdOpen(false);
      setAccountOpen(false);
    };
    window.addEventListener("popstate", restore);
    return () => window.removeEventListener("popstate", restore);
  }, []);

  const navigate = (next: Page) => {
    setNavOpen(false);
    setCmdOpen(false);
    if (next === page) return;
    const url = new URL(window.location.href);
    url.search = new URLSearchParams({ page: next }).toString();
    window.history.pushState(null, "", url);
    setPage(next);
    window.scrollTo(0, 0);
  };

  const toggleRail = () => {
    if (compact) {
      setNavOpen(!navOpen);
      return;
    }
    setRailCollapsed(!railCollapsed);
    try {
      window.localStorage.setItem(RAIL_KEY, String(!railCollapsed));
    } catch {
      // If storage is blocked, keep the preference in this tab.
    }
  };

  useEffect(() => {
    document.documentElement.dataset.theme = dark ? "dark" : "light";
    try {
      window.localStorage.setItem(THEME_KEY, dark ? "dark" : "light");
    } catch {
      // Ignore storage errors.
    }
  }, [dark]);

  const toggleCommands = useCallback(() => {
    setNavOpen(false);
    setCmdIndex(0);
    setCmdQuery("");
    setCmdOpen((prev) => !prev);
  }, []);

  useEffect(() => {
    if (!who?.capabilities.includes("console.read")) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        toggleCommands();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleCommands, who]);

  useEffect(() => {
    if (!who) return;
    let stale = false;
    if (who.capabilities.includes("approvals.decide")) {
      void api
        .approvals()
        .then((list) => {
          if (!stale) setPendingApprovals(list.filter((item) => item.status === "pending").length);
        })
        .catch(() => undefined);
    }
    return () => {
      stale = true;
    };
  }, [who]);

  const signOut = async () => {
    try {
      await api.signOut();
    } catch (error) {
      if (!(error instanceof ApiFailure && error.status === 401)) {
        Modal.error({ title: t("admin.app.signOut"), content: (error as Error).message });
        return;
      }
    }
    window.location.reload();
  };

  const allowed = useMemo(
    () => (who === null || who === undefined ? [] : pagesFor(who.capabilities)),
    [who],
  );
  const sections = useMemo(
    () => (who === null || who === undefined ? [] : navSections(who.capabilities)),
    [who],
  );
  const activeEntry = allowed.find((entry) => entry.key === page) ?? allowed[0];
  const current: Page = activeEntry?.key ?? "overview";

  const cmdLower = cmdQuery.trim().toLowerCase();
  const filteredCommands = allowed.filter((entry) => {
    if (cmdLower === "") return true;
    const label = t(entry.label).toLowerCase();
    const group = t(GROUP_LABELS[entry.group]).toLowerCase();
    return label.includes(cmdLower) || group.includes(cmdLower) || entry.key.includes(cmdLower);
  });

  return (
    <ConfigProvider
      key={currentLocale}
      locale={ANTD_LOCALE[currentLocale]}
      theme={{
        algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        token: {
          colorPrimary: dark ? "#6384ff" : "#2f52df",
          borderRadius: 9,
          fontFamily:
            '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif',
          ...(dark
            ? {
                colorBgContainer: "#131926",
                colorBgElevated: "#182032",
                colorBorderSecondary: "rgba(148, 163, 184, 0.12)",
              }
            : {
                colorBgContainer: "#ffffff",
                colorBorderSecondary: "rgba(15, 23, 42, 0.08)",
              }),
        },
      }}
    >
      <Feedback>
        {session.error ? (
          <Flex justify="center" align="center" style={{ minHeight: "100vh" }} role="alert">
            <Result
              status="error"
              title={t("admin.session.unavailable")}
              subTitle={t("admin.session.retry")}
              extra={
                <Button type="primary" onClick={session.refresh} loading={session.pending}>
                  {t("admin.rv.retry")}
                </Button>
              }
            />
          </Flex>
        ) : who === undefined || (who === null && session.pending) ? (
          <Spin fullscreen />
        ) : who === null ? (
          <SignIn
            onSignedIn={session.refresh}
            dark={dark}
            onToggleTheme={() => setDark((d) => !d)}
          />
        ) : !who.capabilities.includes("console.read") ? (
          <Flex align="center" justify="center" style={{ minHeight: "100vh" }}>
            <Result
              status="403"
              title={t("admin.app.noPerm")}
              subTitle={t("admin.app.noPerm.sub", { name: who.name, login: who.login })}
              extra={<Button onClick={signOut}>{t("admin.app.other")}</Button>}
            />
          </Flex>
        ) : (
          <div className="adm-shell">
            <Navigation compact={compact} open={navOpen} onClose={() => setNavOpen(false)}>
              <aside className={`adm-rail${collapsed ? " collapsed" : ""}`}>
                <div className="adm-brand">
                  <BrandLogo size={30} />
                  {!collapsed && (
                    <div className="adm-brand-meta">
                      <div className="adm-brand-title">
                        <span>Kaelvik</span>
                      </div>
                      <div className="adm-brand-sub">{t("admin.shell.subtitle")}</div>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  className="adm-cmd-btn"
                  onClick={toggleCommands}
                  aria-label={t("admin.shell.search")}
                  title={COMMAND_KEY}
                >
                  <Icon name="search" size={14} />
                  {!collapsed && (
                    <>
                      <span
                        style={{
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {t("admin.shell.search")}
                      </span>
                      <span className="adm-cmd-kbd">{COMMAND_KEY}</span>
                    </>
                  )}
                </button>

                <nav className="adm-nav-scroll" aria-label={t("admin.shell.navigation")}>
                  {sections.map((section) => (
                    <div key={section.group} className="adm-nav-group">
                      {!collapsed && <div className="adm-nav-group-label">{t(section.label)}</div>}
                      {section.pages.map((entry) => {
                        const label = t(entry.label);
                        const isActive = entry.key === current;
                        const button = (
                          <button
                            key={entry.key}
                            type="button"
                            className={`adm-nav-item${isActive ? " active" : ""}`}
                            aria-label={collapsed ? label : undefined}
                            aria-current={isActive ? "page" : undefined}
                            onClick={() => navigate(entry.key)}
                          >
                            <Icon name={entry.icon} size={16} />
                            {!collapsed && (
                              <span
                                style={{
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {label}
                              </span>
                            )}
                            {!collapsed && entry.key === "approvals" && pendingApprovals > 0 && (
                              <span className="adm-nav-badge">{pendingApprovals}</span>
                            )}
                          </button>
                        );
                        return collapsed ? (
                          <Tooltip key={entry.key} placement="right" title={label}>
                            {button}
                          </Tooltip>
                        ) : (
                          button
                        );
                      })}
                    </div>
                  ))}
                </nav>

                <div className="adm-rail-footer">
                  <button
                    type="button"
                    className="adm-profile-trigger"
                    aria-label={t("admin.shell.account")}
                    onClick={() => {
                      setNavOpen(false);
                      setAccountOpen(true);
                    }}
                  >
                    <UserAvatar name={who.name} login={who.login} size={30} />
                    {!collapsed && (
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div
                          style={{
                            fontSize: 13,
                            fontWeight: 600,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {who.name}
                        </div>
                        <div
                          style={{
                            fontSize: 11.5,
                            color: "var(--adm-ink-muted)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          @{who.login}
                        </div>
                      </div>
                    )}
                  </button>
                </div>
              </aside>
            </Navigation>

            <div className="adm-main-wrap">
              <div className="adm-workspace">
                <header className="adm-topbar">
                  <Flex align="center" gap={12} style={{ minWidth: 0 }}>
                    <button
                      type="button"
                      className="adm-icon-btn"
                      onClick={toggleRail}
                      aria-expanded={compact ? navOpen : !collapsed}
                      aria-haspopup={compact ? "dialog" : undefined}
                      title={t(
                        compact
                          ? "admin.shell.navigation"
                          : collapsed
                            ? "admin.shell.expand"
                            : "admin.shell.collapse",
                      )}
                    >
                      <Icon name="sidebar" size={15} />
                    </button>
                    {activeEntry !== undefined && (
                      <div className="adm-breadcrumb">
                        <span>{t(GROUP_LABELS[activeEntry.group])}</span>
                        <span>/</span>
                        <strong>{t(activeEntry.label)}</strong>
                      </div>
                    )}
                  </Flex>

                  <Flex align="center" gap={8}>
                    <span className="adm-status-dot">{t("admin.shell.online")}</span>

                    <Dropdown
                      menu={{
                        selectedKeys: [currentLocale],
                        items: LOCALES.map((code) => ({
                          key: code,
                          label: LOCALE_NAMES[code],
                          onClick: () => setAdminLocale(code as Locale),
                        })),
                      }}
                    >
                      <button
                        type="button"
                        className="adm-icon-btn"
                        title={t("appearance.language")}
                      >
                        <Icon name="globe" size={15} />
                      </button>
                    </Dropdown>

                    <button
                      type="button"
                      className="adm-icon-btn"
                      onClick={() => setDark((d) => !d)}
                      title={t(dark ? "admin.shell.theme.light" : "admin.shell.theme.dark")}
                    >
                      <Icon name={dark ? "sun" : "moon"} size={15} />
                    </button>

                    <Button size="small" onClick={() => setAccountOpen(true)}>
                      <span className="adm-user-name">{who.name}</span>
                    </Button>

                    <Button
                      size="small"
                      aria-label={t("admin.app.signOut")}
                      icon={<Icon name="logout" size={13} />}
                      onClick={signOut}
                    >
                      <span className="adm-signout-text">{t("admin.app.signOut")}</span>
                    </Button>
                  </Flex>
                </header>

                <main className="adm-content">
                  {current === "overview" && (
                    <Overview onNavigate={navigate} pages={allowed} pending={pendingApprovals} />
                  )}
                  {current === "members" && <Members me={who} />}
                  {current === "teams" && <Teams me={who} />}
                  {current === "roles" && <Roles me={who} />}
                  {current === "approvals" && (
                    <Approvals me={who} onPendingChange={setPendingApprovals} />
                  )}
                  {current === "reviews" && <Reviews />}
                  {current === "runner" && <Runner me={who} />}
                  {current === "tickets" && <Tickets />}
                  {current === "projects" && <Projects />}
                  {current === "procedures" && <Procedures />}
                  {current === "models" && <Models />}
                  {current === "knowledge" && <Knowledge />}
                  {current === "usage" && <Usage />}
                  {current === "audit" && <Audit />}
                </main>
              </div>
            </div>

            <AccountDrawer
              who={who}
              open={accountOpen}
              onClose={() => setAccountOpen(false)}
              onSignOut={signOut}
            />

            <Modal
              open={cmdOpen}
              afterOpenChange={(open) => {
                if (open) commandInput.current?.focus();
              }}
              onCancel={() => setCmdOpen(false)}
              footer={null}
              closable={false}
              width={520}
              styles={{ body: { padding: 14 } }}
            >
              <Input
                ref={commandInput}
                autoFocus
                size="large"
                prefix={<Icon name="search" size={16} style={{ color: "var(--adm-ink-faint)" }} />}
                placeholder={t("admin.shell.search")}
                value={cmdQuery}
                aria-label={t("admin.shell.search")}
                role="combobox"
                aria-controls="adm-commands"
                aria-expanded
                aria-activedescendant={filteredCommands[cmdIndex] ? `cmd-${cmdIndex}` : undefined}
                onChange={(e) => {
                  setCmdQuery(e.target.value);
                  setCmdIndex(0);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || filteredCommands.length === 0) return;
                  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                    e.preventDefault();
                    const count = filteredCommands.length;
                    setCmdIndex(
                      (index) => (index + (e.key === "ArrowUp" ? -1 : 1) + count) % count,
                    );
                  } else if (e.key === "Enter" && filteredCommands[cmdIndex]) {
                    navigate(filteredCommands[cmdIndex].key);
                  }
                }}
              />
              <div
                id="adm-commands"
                role="listbox"
                aria-label={t("admin.shell.navigation")}
                className="adm-cmd-list"
              >
                {filteredCommands.length === 0 ? (
                  <Typography.Text
                    type="secondary"
                    style={{ padding: "18px 12px", textAlign: "center" }}
                  >
                    {t("admin.shell.searchEmpty")}
                  </Typography.Text>
                ) : (
                  filteredCommands.map((entry, idx) => (
                    <button
                      key={entry.key}
                      type="button"
                      id={`cmd-${idx}`}
                      ref={
                        idx === cmdIndex
                          ? (node) => node?.scrollIntoView({ block: "nearest" })
                          : undefined
                      }
                      className={`adm-cmd-row${idx === cmdIndex ? " selected" : ""}`}
                      role="option"
                      aria-selected={idx === cmdIndex}
                      tabIndex={-1}
                      onClick={() => navigate(entry.key)}
                    >
                      <Icon name={entry.icon} size={16} />
                      <span style={{ fontWeight: 500 }}>{t(entry.label)}</span>
                      <span
                        style={{ marginLeft: "auto", fontSize: 12, color: "var(--adm-ink-faint)" }}
                      >
                        {t(GROUP_LABELS[entry.group])}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </Modal>
          </div>
        )}
      </Feedback>
    </ConfigProvider>
  );
}
