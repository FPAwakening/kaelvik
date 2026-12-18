import { translator } from "@kaelvik/i18n";
import { describe, expect, it } from "vitest";
import type { ProjectOverview } from "../../shared.js";
import { ago, middleClip, rankProjects } from "./ProjectSwitcher.js";

const project = (path: string, seen?: number): ProjectOverview => ({
  path,
  name: path.split("/").at(-1) ?? path,
  exists: true,
  sessions: [],
  ...(seen === undefined ? {} : { seen }),
});

describe("finding a project in the switcher", () => {
  const all = [
    project("/work/kaelvik", 10),
    project("/work/kaelvik-site", 30),
    project("/home/notes", 20),
    project("/srv/kaelvik-old/api", 40),
  ];

  it("lists everything most recently opened first when nothing is typed", () => {
    expect(rankProjects(all, "").map((p) => p.path)).toEqual([
      "/srv/kaelvik-old/api",
      "/work/kaelvik-site",
      "/home/notes",
      "/work/kaelvik",
    ]);
  });

  it("puts the project named exactly so first, then names that start with it, then paths", () => {
    expect(rankProjects(all, "kaelvik").map((p) => p.path)).toEqual([
      "/work/kaelvik",
      "/work/kaelvik-site",
      "/srv/kaelvik-old/api",
    ]);
  });

  it("needs every word to match, ignoring case", () => {
    expect(rankProjects(all, "WORK site").map((p) => p.path)).toEqual(["/work/kaelvik-site"]);
    expect(rankProjects(all, "nothing-like-it")).toEqual([]);
  });
});

describe("how long ago", () => {
  const now = 1_000_000_000;
  const t = translator("zh-CN");
  it("speaks in minutes, hours and days", () => {
    expect(ago(t, undefined, now)).toBe("");
    expect(ago(t, now - 10_000, now)).toBe("刚刚");
    expect(ago(t, now - 5 * 60_000, now)).toBe("5 分钟前");
    expect(ago(t, now - 3 * 3_600_000, now)).toBe("3 小时前");
    expect(ago(t, now - 30 * 3_600_000, now)).toBe("昨天");
    expect(ago(t, now - 4 * 86_400_000, now)).toBe("4 天前");
  });
});

describe("middle clipping", () => {
  it("keeps both ends of a long project name", () => {
    expect(middleClip("erp-backend-service-with-a-very-long-name")).toBe(
      "erp-backend-…y-long-name",
    );
    expect(middleClip("short")).toBe("short");
  });
});
