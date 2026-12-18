import { LOCALE_NAMES, LOCALES, type Locale, type MessageKey } from "@kaelvik/i18n";
import type { DeviceSignIn } from "@kaelvik/protocol";
import { Alert, Button, Dropdown, Flex, Form, Input, Segmented, Spin, Tag, Typography } from "antd";
import { useEffect, useState } from "react";
import { ApiFailure, api } from "./api.js";
import { locale, setAdminLocale, t } from "./i18n.js";
import { BrandLogo, Icon } from "./icons.js";

import { ReadError, useRead } from "./read.js";

const REASONS: Record<string, MessageKey> = {
  expired: "admin.signin.expired",
  denied: "admin.signin.denied",
  not_allowed: "admin.signin.notAllowed",
  disabled: "admin.signin.disabled",
  invalid_credentials: "admin.signin.invalidCreds",
  rate_limited: "admin.signin.rateLimited",
};

type Channel = "password" | "sso" | "emergency";

export function SignIn({
  onSignedIn,
  dark,
  onToggleTheme,
}: {
  onSignedIn: () => void;
  dark: boolean;
  onToggleTheme: () => void;
}) {
  const methodRead = useRead(api.authMethods);
  const methods = methodRead.data;
  const [selected, setChannel] = useState<Channel>();
  const [attempt, setAttempt] = useState<DeviceSignIn>();
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);

  const switchChannel = (next: Channel) => {
    setProblem(undefined);
    setAttempt(undefined);
    setChannel(next);
  };

  const submitPassword = async (values: { login: string; password: string }) => {
    setProblem(undefined);
    setBusy(true);
    try {
      await api.signInPassword(values.login.trim(), values.password);
      onSignedIn();
    } catch (error) {
      const code = error instanceof ApiFailure ? REASONS[error.code] : undefined;
      setProblem(code !== undefined ? t(code) : (error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const submitEmergency = async (values: { token: string }) => {
    setProblem(undefined);
    setBusy(true);
    try {
      await api.signInEmergency(values.token.trim());
      onSignedIn();
    } catch (error) {
      const code = error instanceof ApiFailure ? REASONS[error.code] : undefined;
      setProblem(code !== undefined ? t(code) : (error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const startSso = async () => {
    setProblem(undefined);
    setBusy(true);
    try {
      setAttempt(await api.startSignIn());
    } catch (error) {
      setProblem(
        error instanceof ApiFailure && error.code === "sign_in_disabled"
          ? t("admin.signin.noMethod")
          : t("admin.signin.startFailed", { error: (error as Error).message }),
      );
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (attempt === undefined) return;
    let stopped = false;
    let delay = Math.max(1, attempt.interval) * 1000;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      if (stopped) return;
      try {
        const result = await api.pollSignIn(attempt.handle);
        if (stopped) return;
        if (result.status === "ok") {
          onSignedIn();
          return;
        }
        if (result.status === "failed") {
          setAttempt(undefined);
          setProblem(t(REASONS[result.reason] ?? "admin.signin.failed"));
          return;
        }
        if (result.status === "slow_down") delay += 5000;
      } catch {
        // Transient network hiccup; poll again.
      }
      timer = setTimeout(ask, delay);
    };
    timer = setTimeout(ask, delay);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [attempt, onSignedIn]);

  const ssoProvider = methods?.sso?.provider;
  const tabs: { value: Channel; label: string }[] = [];
  if (methods?.local && methods.hasLocalUsers) {
    tabs.push({ value: "password", label: t("admin.signin.tab.password") });
  }
  if (ssoProvider !== undefined) {
    tabs.push({ value: "sso", label: t("admin.signin.tab.sso") });
  }
  const channel = selected ?? tabs[0]?.value ?? (methods?.emergencyToken ? "emergency" : undefined);

  return (
    <div className="adm-login-shell">
      <aside className="adm-login-showcase">
        <div className="adm-login-grid-bg" />
        <Flex align="center" gap={12} style={{ position: "relative", zIndex: 1 }}>
          <BrandLogo size={36} />
          <div>
            <div style={{ fontSize: 17, fontWeight: 700, letterSpacing: "-0.02em" }}>Kaelvik</div>
            <div style={{ fontSize: 12, color: "rgba(203, 213, 225, 0.72)" }}>
              {t("admin.shell.subtitle")}
            </div>
          </div>
        </Flex>

        <div style={{ position: "relative", zIndex: 1, maxWidth: 520, margin: "40px 0" }}>
          <h1
            style={{
              fontSize: 32,
              fontWeight: 700,
              letterSpacing: "-0.03em",
              lineHeight: 1.24,
              margin: "0 0 16px",
              color: "#ffffff",
            }}
          >
            {t("admin.signin.heroTitle")}
          </h1>
          <p
            style={{
              fontSize: 15,
              lineHeight: 1.7,
              color: "rgba(226, 232, 240, 0.78)",
              margin: "0 0 28px",
            }}
          >
            {t("admin.signin.heroSub")}
          </p>
          <Flex vertical gap={10}>
            <div className="adm-login-pillar">
              <Icon name="shield" size={18} style={{ color: "#818cf8" }} />
              <span>{t("admin.signin.pillar1")}</span>
            </div>
            <div className="adm-login-pillar">
              <Icon name="audit" size={18} style={{ color: "#34d399" }} />
              <span>{t("admin.signin.pillar2")}</span>
            </div>
            <div className="adm-login-pillar">
              <Icon name="key" size={18} style={{ color: "#fbbf24" }} />
              <span>{t("admin.signin.pillar3")}</span>
            </div>
          </Flex>
        </div>

        <Flex
          align="center"
          justify="space-between"
          style={{
            position: "relative",
            zIndex: 1,
            fontSize: 12.5,
            color: "rgba(148,163,184,0.85)",
          }}
        >
          <span>Kaelvik Security Core · Ed25519 + SHA-256</span>
          {methods && <span>{t("admin.shell.online")}</span>}
        </Flex>
      </aside>

      <main className="adm-login-pane">
        <Flex gap={8} style={{ position: "absolute", top: 20, right: 24 }} align="center">
          <Dropdown
            menu={{
              selectedKeys: [locale],
              items: LOCALES.map((code) => ({
                key: code,
                label: LOCALE_NAMES[code],
                onClick: () => setAdminLocale(code as Locale),
              })),
            }}
          >
            <button type="button" className="adm-icon-btn" title={t("appearance.language")}>
              <Icon name="globe" size={15} />
            </button>
          </Dropdown>
          <button
            type="button"
            className="adm-icon-btn"
            onClick={onToggleTheme}
            title={t(dark ? "admin.shell.theme.light" : "admin.shell.theme.dark")}
          >
            <Icon name={dark ? "sun" : "moon"} size={15} />
          </button>
        </Flex>

        <div className="adm-login-card">
          <Flex align="center" gap={10} style={{ marginBottom: 18 }}>
            <BrandLogo size={32} />
            <div>
              <div style={{ fontSize: 19, fontWeight: 700, letterSpacing: "-0.02em" }}>
                {t("admin.signin.welcome")}
              </div>
              <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                {t("admin.signin.welcomeSub")}
              </Typography.Text>
            </div>
          </Flex>

          <ReadError read={methodRead} />
          {methods === undefined && !methodRead.error && <Spin />}
          {methods && channel === undefined && (
            <Alert showIcon type="warning" title={t("admin.signin.noMethod")} />
          )}
          {tabs.length > 1 && channel !== "emergency" && (
            <Segmented
              block
              value={channel}
              options={tabs}
              onChange={(val) => switchChannel(val as Channel)}
              style={{ marginBottom: 20 }}
            />
          )}

          {problem !== undefined && (
            <Alert type="error" showIcon message={problem} style={{ marginBottom: 16 }} />
          )}

          {channel === "password" && (
            <Form
              layout="vertical"
              onFinish={submitPassword}
              requiredMark={false}
              scrollToFirstError={{ focus: true }}
            >
              <Form.Item
                name="login"
                label={t("admin.signin.loginLabel")}
                rules={[{ required: true, message: t("admin.me.loginRequired") }]}
              >
                <Input
                  size="large"
                  autoComplete="username"
                  placeholder={t("admin.signin.loginPh")}
                />
              </Form.Item>
              <Form.Item
                name="password"
                label={t("admin.signin.pwdLabel")}
                rules={[{ required: true }]}
              >
                <Input.Password
                  size="large"
                  autoComplete="current-password"
                  placeholder={t("admin.signin.pwdPh")}
                />
              </Form.Item>
              <Button type="primary" size="large" htmlType="submit" block loading={busy}>
                {t("admin.signin.pwdSubmit")}
              </Button>
            </Form>
          )}

          {channel === "sso" && ssoProvider !== undefined && (
            <Flex vertical gap={14}>
              <Flex align="center" justify="space-between">
                <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                  {t("admin.signin.ssoDesc", { provider: ssoProvider.toUpperCase() })}
                </Typography.Text>
                <Tag color="geekblue">{ssoProvider.toUpperCase()}</Tag>
              </Flex>
              {attempt === undefined ? (
                <Button type="primary" size="large" block loading={busy} onClick={startSso}>
                  {t("admin.signin.start")}
                </Button>
              ) : (
                <Flex
                  vertical
                  gap={12}
                  style={{
                    padding: 16,
                    borderRadius: 12,
                    background: "var(--adm-surface-subtle)",
                    border: "1px solid var(--adm-border)",
                  }}
                >
                  {attempt.userCode === "" ? (
                    <Typography.Text type="secondary">{t("admin.signin.browser")}</Typography.Text>
                  ) : (
                    <>
                      <Typography.Text type="secondary">
                        {t("admin.signin.enterCode")}
                      </Typography.Text>
                      <Typography.Title
                        level={2}
                        copyable
                        style={{
                          margin: 0,
                          letterSpacing: "0.14em",
                          fontFamily: "var(--adm-mono)",
                        }}
                      >
                        {attempt.userCode}
                      </Typography.Title>
                    </>
                  )}
                  <Button
                    type="primary"
                    size="large"
                    href={attempt.verificationUri}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t("admin.signin.open")}
                  </Button>
                  <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                    {t("admin.signin.auto")}
                  </Typography.Text>
                  <Button type="link" size="small" onClick={() => setAttempt(undefined)}>
                    {t("admin.signin.cancel")}
                  </Button>
                </Flex>
              )}
            </Flex>
          )}

          {channel === "emergency" && (
            <Form
              layout="vertical"
              onFinish={submitEmergency}
              requiredMark={false}
              scrollToFirstError={{ focus: true }}
            >
              <Alert
                type="warning"
                showIcon
                message={t("admin.signin.emergencyDesc")}
                style={{ marginBottom: 16 }}
              />
              <Form.Item
                name="token"
                label={t("admin.signin.emergencyLabel")}
                rules={[{ required: true }]}
              >
                <Input.Password
                  size="large"
                  autoComplete="off"
                  placeholder={t("admin.signin.emergencyPh")}
                />
              </Form.Item>
              <Button type="primary" size="large" htmlType="submit" block loading={busy}>
                {t("admin.signin.emergencySubmit")}
              </Button>
            </Form>
          )}
          {methods?.emergencyToken && tabs.length > 0 && (
            <Button
              type="link"
              block
              disabled={busy}
              style={{ marginTop: 12 }}
              onClick={() =>
                switchChannel(
                  channel === "emergency" ? (tabs[0]?.value ?? "password") : "emergency",
                )
              }
            >
              {channel === "emergency" ? tabs[0]?.label : t("admin.signin.tab.emergency")}
            </Button>
          )}
        </div>
      </main>
    </div>
  );
}
