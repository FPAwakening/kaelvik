import type { MessageKey, Translate } from "@kaelvik/i18n";
import type { MenuProps } from "antd";
import type { IconName } from "./icons.js";

export type NavGroup = "insights" | "identity" | "governance" | "automation";

export const GROUP_LABELS: Record<NavGroup, MessageKey> = {
  insights: "admin.nav.group.insights",
  identity: "admin.nav.group.identity",
  governance: "admin.nav.group.governance",
  automation: "admin.nav.group.automation",
};

export const NAV_GROUPS: readonly NavGroup[] = ["insights", "identity", "governance", "automation"];

/**
 * The console's pages in reading order, grouped into four operational domains
 * and bound to the capability each page's endpoints require (ADR 0081).
 */
export const PAGES = [
  {
    key: "overview",
    label: "admin.nav.overview",
    capability: "console.read",
    group: "insights",
    icon: "overview",
  },
  {
    key: "usage",
    label: "admin.nav.usage",
    capability: "console.read",
    group: "insights",
    icon: "usage",
  },
  {
    key: "members",
    label: "admin.nav.members",
    capability: "members.manage",
    group: "identity",
    icon: "members",
  },
  {
    key: "teams",
    label: "admin.nav.teams",
    capability: "members.manage",
    group: "identity",
    icon: "teams",
  },
  {
    key: "roles",
    label: "admin.nav.roles",
    capability: "members.manage",
    group: "identity",
    icon: "roles",
  },
  {
    key: "projects",
    label: "admin.nav.projects",
    capability: "projects.manage",
    group: "identity",
    icon: "projects",
  },
  {
    key: "procedures",
    label: "admin.nav.procedures",
    capability: "policy.manage",
    group: "governance",
    icon: "procedures",
  },
  {
    key: "approvals",
    label: "admin.nav.approvals",
    capability: "approvals.decide",
    group: "governance",
    icon: "approvals",
  },
  {
    key: "models",
    label: "admin.nav.models",
    capability: "models.manage",
    group: "governance",
    icon: "models",
  },
  {
    key: "audit",
    label: "admin.nav.audit",
    capability: "audit.read",
    group: "governance",
    icon: "audit",
  },
  {
    key: "runner",
    label: "admin.nav.runner",
    capability: "runner.manage",
    group: "automation",
    icon: "runner",
  },
  {
    key: "tickets",
    label: "admin.nav.tickets",
    capability: "runner.manage",
    group: "automation",
    icon: "tickets",
  },
  {
    key: "reviews",
    label: "admin.nav.reviews",
    capability: "console.read",
    group: "automation",
    icon: "reviews",
  },
  {
    key: "knowledge",
    label: "admin.nav.knowledge",
    capability: "knowledge.manage",
    group: "automation",
    icon: "knowledge",
  },
] as const satisfies readonly {
  key: string;
  label: MessageKey;
  capability: string;
  group: NavGroup;
  icon: IconName;
}[];

export type Page = (typeof PAGES)[number]["key"];
export type PageEntry = (typeof PAGES)[number];

export function pageFromSearch(search: string): Page {
  const params = new URLSearchParams(search);
  const page = params.get("page") ?? (params.get("focus") ? "approvals" : "overview");
  return PAGES.find((entry) => entry.key === page)?.key ?? "overview";
}

/**
 * Every page the signed-in caller's effective capabilities allow them to open.
 */
export function pagesFor(capabilities: readonly string[]): readonly PageEntry[] {
  return PAGES.filter((page) => capabilities.includes(page.capability));
}

/**
 * Grouped navigation sections for the custom sidebar rail.
 */
export function navSections(
  capabilities: readonly string[],
): { group: NavGroup; label: MessageKey; pages: PageEntry[] }[] {
  const allowed = pagesFor(capabilities);
  return NAV_GROUPS.map((group) => ({
    group,
    label: GROUP_LABELS[group],
    pages: allowed.filter((page) => page.group === group),
  })).filter((section) => section.pages.length > 0);
}

/**
 * AntD menu projection kept for programmatic/test callers.
 */
export function menuItems(
  t: Translate,
  capabilities?: readonly string[],
): NonNullable<MenuProps["items"]> {
  const pages = capabilities === undefined ? [...PAGES] : [...pagesFor(capabilities)];
  return pages.map((page) => ({ key: page.key, label: t(page.label) }));
}
