import { mkdir, rmdir, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type SkillExport, skillSource } from "../skill-source.js";

export async function exportSkillSource(
  input: unknown,
  chooseParent: (id: string) => Promise<string | undefined>,
): Promise<SkillExport> {
  const source = skillSource(input);
  if (!source.ok) return { status: "error", problem: source.problem };
  const { manifest, markdown } = source;
  try {
    const parent = await chooseParent(manifest.id);
    if (!parent) return { status: "cancelled" };
    const folder = join(parent, manifest.id);
    await mkdir(folder, { mode: 0o700 });
    const skill = join(folder, "SKILL.md");
    const options = { flag: "wx", mode: 0o600 };
    // The manifest is written last so a partial export is not a package.
    try {
      await writeFile(skill, markdown, options);
      try {
        await writeFile(
          join(folder, "extension.json"),
          `${JSON.stringify(manifest, null, 2)}\n`,
          options,
        );
      } catch (error) {
        await unlink(skill).catch(() => undefined);
        throw error;
      }
    } catch (error) {
      await rmdir(folder).catch(() => undefined);
      throw error;
    }
    return { status: "saved", path: folder };
  } catch (error) {
    const exists = (error as NodeJS.ErrnoException).code === "EEXIST";
    return {
      status: "error",
      problem: exists ? "set.skillSource.conflict" : "set.skillSource.failed",
    };
  }
}
