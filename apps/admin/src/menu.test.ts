import { translator } from "@kaelvik/i18n";
import { describe, expect, it } from "vitest";
import { menuItems, navSections, PAGES, pageFromSearch } from "./menu.js";

const t = translator("zh-CN");

it("opens only declared console pages and recognizes existing approval links", () => {
  expect(pageFromSearch("")).toBe("overview");
  expect(pageFromSearch("?page=runner")).toBe("runner");
  expect(pageFromSearch("?focus=id")).toBe("approvals");
  expect(pageFromSearch("?page=../../admin")).toBe("overview");
});

describe("menuItems & navSections", () => {
  it("shows every page flat", () => {
    const items = menuItems(t);
    expect(items.map((item) => item?.key)).toEqual(PAGES.map((page) => page.key));
  });

  it("lists only the pages and groups the caller's capabilities allow (ADR 0081)", () => {
    const complianceCaps = ["console.read", "policy.manage", "audit.read"];
    const compliance = menuItems(t, complianceCaps);
    expect(compliance.map((item) => item?.key)).toEqual([
      "overview",
      "usage",
      "procedures",
      "audit",
      "reviews",
    ]);
    const sections = navSections(complianceCaps);
    expect(sections.map((section) => section.group)).toEqual([
      "insights",
      "governance",
      "automation",
    ]);
  });
});
