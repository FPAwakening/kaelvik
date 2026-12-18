import { Button, Card, Col, Flex, Row, Typography } from "antd";
import { useEffect, useState } from "react";
import { api } from "./api.js";
import { locale, t } from "./i18n.js";
import type { Page, PageEntry } from "./menu.js";
import { ReadError, useRead } from "./read.js";
import { KpiCard, PageHeader, SurfaceCard } from "./ui.js";

export function Overview({
  onNavigate,
  pages,
  pending,
}: {
  onNavigate: (page: Page) => void;
  pages: readonly PageEntry[];
  pending: number;
}) {
  const overview = useRead(api.overview);
  const summary = overview.data;
  const [key, setKey] = useState<{ publicKey: string; fingerprint: string } | null>();

  useEffect(() => {
    void api.policyKey().then(setKey, () => setKey(null));
  }, []);

  if (summary === undefined)
    return overview.error ? <ReadError read={overview} /> : <Card loading />;

  const lastDay = (decision: string) => summary.audit.lastDay[decision] ?? 0;

  return (
    <Flex vertical gap={22}>
      <PageHeader
        icon="overview"
        title={t("admin.ov.title")}
        subtitle={t("admin.ov.footnote", { total: summary.audit.total })}
        actions={pages
          .filter(
            ({ key }) =>
              key === "members" ||
              key === "roles" ||
              key === "procedures" ||
              (key === "approvals" && pending > 0),
          )
          .map(({ key, label }) => (
            <Button
              key={key}
              type={key === (pending ? "approvals" : "procedures") ? "primary" : "default"}
              onClick={() => onNavigate(key)}
            >
              {key === "approvals" ? `${t("admin.ap.pending")} (${pending})` : t(label)}
            </Button>
          ))}
      />

      <div className="adm-kpi-grid">
        <KpiCard
          label={t("admin.ov.members")}
          value={summary.members.active}
          sub={t("admin.ov.members.sub", {
            disabled: summary.members.disabled,
            invited: summary.members.invited,
          })}
          icon="members"
        />
        <KpiCard
          label={t("admin.ov.signedIn")}
          value={summary.signedIn}
          sub={t("admin.shell.online")}
          icon="user"
        />
        <KpiCard
          label={t("admin.ov.policy")}
          value={summary.policy === null ? t("admin.ov.none") : `v${summary.policy.version}`}
          sub={
            summary.policy === null
              ? undefined
              : `${summary.policy.publishedBy} · ${new Date(summary.policy.publishedAt).toLocaleString(locale)}`
          }
          icon="procedures"
        />
        <KpiCard
          label={t("admin.ov.devices")}
          value={summary.audit.devicesLastDay}
          sub={t("admin.ov.lastDay")}
          icon="device"
        />
      </div>

      <SurfaceCard title={t("admin.ov.lastDay")}>
        <div className="adm-kpi-grid" style={{ marginBottom: 0 }}>
          <KpiCard
            label={t("admin.ov.violations")}
            value={lastDay("violation")}
            danger={lastDay("violation") > 0}
            icon="alert"
          />
          <KpiCard label={t("admin.ov.denied")} value={lastDay("denied")} icon="shield" />
          <KpiCard label={t("admin.ov.refused")} value={lastDay("refused")} icon="lock" />
          <KpiCard label={t("admin.ov.approved")} value={lastDay("approved")} icon="approvals" />
        </div>
      </SurfaceCard>

      <Row gutter={[16, 16]}>
        <Col xs={24}>
          <SurfaceCard title={t("admin.ov.key")}>
            {key === undefined ? (
              <Typography.Text type="secondary">{t("admin.ov.loading")}</Typography.Text>
            ) : key === null ? (
              <Typography.Text type="secondary">{t("admin.ov.noKey")}</Typography.Text>
            ) : (
              <Flex vertical gap={8}>
                <div>
                  <Typography.Text type="secondary">{t("admin.ov.fingerprint")} </Typography.Text>
                  <Typography.Text code copyable strong style={{ fontFamily: "var(--adm-mono)" }}>
                    {key.fingerprint}
                  </Typography.Text>
                </div>
                <Typography.Paragraph type="secondary" style={{ margin: 0, fontSize: 13 }}>
                  {t("admin.ov.keyTip")}
                </Typography.Paragraph>
              </Flex>
            )}
          </SurfaceCard>
        </Col>
      </Row>
    </Flex>
  );
}
