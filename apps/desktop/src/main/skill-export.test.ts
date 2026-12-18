import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frontMatter } from "@kaelvik/agent-runtime";
import { readPackageSource } from "@kaelvik/extensions";
import { LOCALES, translator } from "@kaelvik/i18n";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type SkillDraft, skillSource } from "../skill-source.js";
import { exportSkillSource } from "./skill-export.js";

const draft: SkillDraft = {
  name: "Meeting_Notes",
  id: "",
  title: "",
  author: "",
  version: "1.0.0",
  description: "Extract decisions from the notes.",
  body: "List the decisions.",
};

describe("skill source export", () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root !== undefined) await rm(root, { recursive: true, force: true });
    root = undefined;
  });

  it.each(LOCALES)(
    "writes the %s example as a two-file source the author CLI accepts",
    async (locale) => {
      const t = translator(locale);
      const input = {
        ...draft,
        title: t("set.skillSource.demoTitle"),
        description: t("set.skillSource.demoDescription"),
        body: t("set.skillSource.demoBody"),
        permissions: ["agent.mcp"],
        entry: "../demo.js",
        signature: "not a signature",
        previous: { dir: "not exported" },
      };
      const preview = skillSource(input);
      if (!preview.ok) throw new Error(preview.problem);
      root = await mkdtemp(join(tmpdir(), "kaelvik-skill-"));
      const folder = join(root, "local.meeting-notes");
      expect(await exportSkillSource(input, async () => root)).toEqual({
        status: "saved",
        path: folder,
      });
      expect((await readdir(folder)).sort()).toEqual(["SKILL.md", "extension.json"]);
      const source = JSON.parse(await readFile(join(folder, "extension.json"), "utf8"));
      expect(source).toEqual(preview.manifest);
      expect(source).not.toHaveProperty("signature");
      expect(source).not.toHaveProperty("previous");
      expect(await readPackageSource(folder)).toMatchObject({
        id: "local.meeting-notes",
        manifestVersion: 1,
        type: "skill",
        name: input.title,
        entry: "SKILL.md",
        permissions: ["agent.skill"],
        files: [{ path: "SKILL.md" }],
      });
      const markdown = await readFile(join(folder, "SKILL.md"), "utf8");
      expect(markdown).toBe(preview.markdown);
      const parsed = frontMatter(markdown);
      expect(parsed.fields).toEqual({ name: draft.name, description: input.description });
      expect(parsed.body.trim()).toBe(input.body);
    },
  );

  it("honors cancellation and never overwrites a previous export", async () => {
    root = await mkdtemp(join(tmpdir(), "kaelvik-skill-"));
    expect(await exportSkillSource(draft, async () => undefined)).toEqual({ status: "cancelled" });
    expect(await readdir(root)).toEqual([]);
    const input = { ...draft, id: "team.notes", author: "Studio", version: "2.1.3" };
    const choose = vi.fn(async () => root);
    await exportSkillSource(input, choose);
    expect(choose).toHaveBeenCalledWith("team.notes");
    const again = await exportSkillSource({ ...input, body: "Change" }, choose);
    expect(again).toEqual({ status: "error", problem: "set.skillSource.conflict" });
    const folder = join(root, input.id);
    expect((await readFile(join(folder, "SKILL.md"), "utf8")).trimEnd().endsWith(draft.body)).toBe(
      true,
    );
    expect(await readPackageSource(folder)).toMatchObject({
      author: { name: "Studio" },
      version: input.version,
    });
  });

  it("rejects invalid paths, versions and truncated content before requesting a folder", async () => {
    const choose = vi.fn();
    for (const invalid of [
      null,
      { ...draft, id: "../other" },
      { ...draft, id: "con.notes" },
      { ...draft, id: "local.a\\b" },
      { ...draft, version: "01.0.0" },
      { ...draft, name: "a\n---" },
      { ...draft, description: "a".repeat(401) },
      { ...draft, body: "x".repeat(40001) },
      { ...draft, body: " " },
    ]) {
      expect((await exportSkillSource(invalid, choose)).status).toBe("error");
    }
    expect(choose).not.toHaveBeenCalled();
  });
});
