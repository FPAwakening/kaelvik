import type { ExtensionSource } from "@kaelvik/extensions";
import type { MessageKey } from "@kaelvik/i18n";

export const EXTENSION_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const ID = /^[a-z0-9][a-z0-9-]{0,39}\.[a-z0-9][a-z0-9-]{0,39}$/;
const DEVICE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./;
const VERSION = /^(?:0|[1-9]\d{0,5})(?:\.(?:0|[1-9]\d{0,5})){2}$/;

export interface SkillDraft {
  name: string;
  description: string;
  body: string;
  title: string;
  author: string;
  id: string;
  version: string;
}

export type SkillExport =
  | { status: "saved"; path: string }
  | { status: "cancelled" }
  | { status: "error"; problem: MessageKey };

export function defaultSkillId(name: string): string {
  return `local.${name.trim().toLowerCase().replaceAll("_", "-").slice(0, 40)}`;
}

/** Build the preview and the export from the same allowlist, never a renderer-provided manifest. */
export function skillSource(
  raw: unknown,
): { ok: true; manifest: ExtensionSource; markdown: string } | { ok: false; problem: MessageKey } {
  if (typeof raw !== "object" || raw === null)
    return { ok: false, problem: "set.skillSource.failed" };
  const draft = raw as Partial<SkillDraft>;
  const line = (value: unknown) =>
    typeof value === "string" ? value.replace(/[\r\n]+/g, " ").trim() : "";
  const name = line(draft.name);
  if (!EXTENSION_NAME.test(name)) return { ok: false, problem: "main.ext.nameRule" };
  const description = line(draft.description);
  if (!description || description.length > 400 || description.includes("\0"))
    return { ok: false, problem: "set.skillSource.badDescription" };
  const body = typeof draft.body === "string" ? draft.body.trim() : "";
  if (!body || body.length > 40_000 || body.includes("\0"))
    return { ok: false, problem: "set.skillSource.badBody" };
  const id = line(draft.id) || defaultSkillId(name);
  if (!ID.test(id) || DEVICE.test(id)) return { ok: false, problem: "set.skillSource.badId" };
  const version = line(draft.version);
  if (!VERSION.test(version)) return { ok: false, problem: "set.skillSource.badVersion" };
  const title = line(draft.title) || name.slice(0, 40);
  const author = line(draft.author) || id.slice(0, id.indexOf("."));
  if (title.length > 40 || author.length > 60 || title.includes("\0") || author.includes("\0"))
    return { ok: false, problem: "set.skillSource.badMetadata" };
  return {
    ok: true,
    manifest: {
      id,
      name: title,
      version,
      type: "skill",
      description,
      author: { name: author },
      engines: { kaelvik: ">=0.0.0" },
      permissions: ["agent.skill"],
      entry: "SKILL.md",
    },
    markdown: `---\nname: ${name}\ndescription: "${description}"\n---\n\n${body}\n`,
  };
}
