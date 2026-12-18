import { Flex, Grid, Table, type TableColumnType, type TableProps, Tag, Typography } from "antd";
import type { ReactNode } from "react";
import { t } from "./i18n.js";
import { Icon, type IconName } from "./icons.js";

type RecordColumn<T> = Pick<TableColumnType<T>, "width" | "align" | "fixed"> & {
  title: string;
  render: (value: unknown, row: T) => ReactNode;
};

export function RecordTable<T extends { id: string }>({
  columns,
  ...props
}: Omit<TableProps<T>, "columns"> & { columns: RecordColumn<T>[] }) {
  const { md } = Grid.useBreakpoint();
  if (md) {
    return <Table<T> rowKey="id" scroll={{ x: "max-content" }} columns={columns} {...props} />;
  }
  return (
    <Table<T>
      rowKey="id"
      showHeader={false}
      tableLayout="fixed"
      columns={[
        {
          render: (_, row) => (
            <dl className="adm-record">
              {columns.map(({ title, render }) => {
                const content = render(undefined, row);
                if (content === null || content === undefined || content === "—") return null;
                return (
                  <div key={title}>
                    <dt>{title}</dt>
                    <dd>{content}</dd>
                  </div>
                );
              })}
            </dl>
          ),
        },
      ]}
      {...props}
    />
  );
}

const AVATAR_PALETTE = [
  "linear-gradient(135deg, #3B82F6, #1D4ED8)",
  "linear-gradient(135deg, #6366F1, #4338CA)",
  "linear-gradient(135deg, #0D9488, #0F766E)",
  "linear-gradient(135deg, #8B5CF6, #6D28D9)",
  "linear-gradient(135deg, #EC4899, #BE185D)",
  "linear-gradient(135deg, #F59E0B, #B45309)",
];

function hashSeed(input: string): number {
  let h = 0;
  for (let i = 0; i < input.length; i++) {
    h = (h * 31 + input.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

export function UserAvatar({
  name,
  login,
  size = 30,
}: {
  name: string;
  login: string;
  size?: number;
}) {
  const bg = AVATAR_PALETTE[hashSeed(login || name) % AVATAR_PALETTE.length];
  const initial = (name.trim() || login.trim() || "?").slice(0, 1);
  return (
    <span
      className="adm-avatar"
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size * 0.28),
        fontSize: Math.round(size * 0.43),
        background: bg,
      }}
    >
      {initial}
    </span>
  );
}

export function SourceTag({ provider }: { provider: string | undefined }) {
  const kind = (provider ?? "github").toLowerCase();
  if (kind === "local") return <Tag color="blue">{t("admin.me.source.local")}</Tag>;
  if (kind === "github") return <Tag>{t("admin.me.source.github")}</Tag>;
  if (kind === "oidc") return <Tag color="geekblue">{t("admin.me.source.oidc")}</Tag>;
  if (kind === "scim") return <Tag color="purple">{t("admin.me.source.scim")}</Tag>;
  if (kind === "emergency") return <Tag color="gold">{t("admin.me.source.emergency")}</Tag>;
  return <Tag>{provider}</Tag>;
}

export function PageHeader({
  icon,
  title,
  subtitle,
  badge,
  actions,
}: {
  icon?: IconName | undefined;
  title: string;
  subtitle?: string | undefined;
  badge?: ReactNode | undefined;
  actions?: ReactNode | undefined;
}) {
  return (
    <div className="adm-page-head">
      <div>
        <div className="adm-page-title-row">
          {icon !== undefined && (
            <span className="adm-page-icon">
              <Icon name={icon} size={18} />
            </span>
          )}
          <h1 className="adm-page-title">{title}</h1>
          {badge}
        </div>
        {subtitle !== undefined && <p className="adm-page-sub">{subtitle}</p>}
      </div>
      {actions !== undefined && (
        <Flex gap={8} align="center" wrap="wrap">
          {actions}
        </Flex>
      )}
    </div>
  );
}

export function KpiCard({
  label,
  value,
  sub,
  icon,
  danger,
}: {
  label: string;
  value: ReactNode;
  sub?: ReactNode | undefined;
  icon?: IconName | undefined;
  danger?: boolean | undefined;
}) {
  return (
    <div className="adm-kpi-card">
      <div className="adm-kpi-top">
        <span>{label}</span>
        {icon !== undefined && <Icon name={icon} size={15} />}
      </div>
      <div className={`adm-kpi-val${danger === true ? " danger" : ""}`}>{value}</div>
      {sub !== undefined && <div className="adm-kpi-sub">{sub}</div>}
    </div>
  );
}

export function SurfaceCard({
  title,
  subtitle,
  extra,
  noPadding,
  children,
}: {
  title?: ReactNode | undefined;
  subtitle?: ReactNode | undefined;
  extra?: ReactNode | undefined;
  noPadding?: boolean | undefined;
  children: ReactNode;
}) {
  return (
    <div className="adm-surface-card">
      {(title !== undefined || extra !== undefined) && (
        <div className="adm-surface-head">
          <div>
            {title !== undefined && <div className="adm-surface-title">{title}</div>}
            {subtitle !== undefined && (
              <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                {subtitle}
              </Typography.Text>
            )}
          </div>
          {extra !== undefined && (
            <Flex gap={8} align="center" wrap="wrap">
              {extra}
            </Flex>
          )}
        </div>
      )}
      <div className={noPadding === true ? undefined : "adm-surface-body"}>{children}</div>
    </div>
  );
}

/** Generates a random 16-character strong password suitable for initial provisioning. */
export function generateStrongPassword(): string {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const symbols = "!@#$%&*";
  const all = upper + lower + digits + symbols;
  const bytes = new Uint32Array(16);
  crypto.getRandomValues(bytes);
  const pick = (pool: string, index: number) => pool[(bytes[index] ?? 0) % pool.length] ?? "A";
  const chars = [
    pick(upper, 0),
    pick(lower, 1),
    pick(digits, 2),
    pick(symbols, 3),
    ...Array.from({ length: 12 }, (_, idx) => pick(all, idx + 4)),
  ];
  return chars.join("");
}
