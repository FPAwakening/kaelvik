import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Message } from "@kaelvik/engine";
import type { GroupExecutionMode, GroupExecutionTarget } from "../groups.js";
import { currentLocale, t } from "./i18n.js";

/** What the person has said about a conversation beyond its content: a name, a pin, the archive. */
export interface SessionMark {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  meetingReview?: "merged" | "discarded";
  groupExecution?: {
    mode: GroupExecutionMode;
    target: GroupExecutionTarget;
    reviewHash?: string;
    resultVersion?: string;
  };
}

/** Kept in the app's data folder, beside the conversation store; nothing in it is secret. */
export class SessionMarks {
  private marks: Record<string, SessionMark> | undefined;
  constructor(private readonly file: string) {}

  private async load(): Promise<Record<string, SessionMark>> {
    if (this.marks !== undefined) return this.marks;
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as unknown;
      this.marks =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, SessionMark>)
          : {};
    } catch {
      this.marks = {};
    }
    return this.marks;
  }

  async all(): Promise<Record<string, SessionMark>> {
    return { ...(await this.load()) };
  }

  async reviewed(
    id: string,
    decision: "merged" | "discarded",
    resultVersion?: string,
  ): Promise<void> {
    const marks = await this.load();
    const existing = marks[id]?.groupExecution;
    marks[id] = { ...marks[id], meetingReview: decision };
    if (existing && decision === "merged" && resultVersion) existing.resultVersion = resultVersion;
    await this.save();
  }

  async bindGroupExecution(
    id: string,
    mode: GroupExecutionMode,
    target: GroupExecutionTarget,
  ): Promise<void> {
    const marks = await this.load();
    if (marks[id]?.groupExecution) throw new Error(t("meeting.stale"));
    marks[id] = { ...marks[id], groupExecution: { mode, target } };
    await this.save();
  }

  async bindGroupReview(id: string, reviewHash: string): Promise<void> {
    const marks = await this.load();
    const execution = marks[id]?.groupExecution;
    if (!execution) throw new Error(t("meeting.stale"));
    execution.reviewHash = reviewHash;
    await this.save();
  }

  /** Changes what is given; an empty title goes back to the conversation's own. */
  async set(id: string, change: unknown): Promise<SessionMark> {
    const marks = await this.load();
    const given = (change ?? {}) as Record<string, unknown>;
    const next: SessionMark = { ...marks[id] };
    if (typeof given.title === "string") {
      const title = given.title.replace(/\s+/g, " ").trim().slice(0, 80);
      if (title === "") delete next.title;
      else next.title = title;
    }
    for (const key of ["pinned", "archived"] as const) {
      if (given[key] === true) next[key] = true;
      else if (given[key] === false) delete next[key];
    }
    if (Object.keys(next).length === 0) delete marks[id];
    else marks[id] = next;
    await this.save();
    return next;
  }

  async forget(id: string): Promise<void> {
    const marks = await this.load();
    if (marks[id] === undefined) return;
    delete marks[id];
    await this.save();
  }

  private async save(): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify(this.marks ?? {}, null, 2));
  }
}

const fence = (text: string) => {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  return "`".repeat(longest + 1);
};

/**
 * A conversation as Markdown for the person to keep or share: what was asked,
 * what was answered and which steps were taken. Pictures and tool output
 * beyond a short excerpt are left out.
 */
export function conversationMarkdown(
  title: string,
  messages: readonly Message[],
  at = new Date(),
  mark?: { by?: string | undefined; id: string },
): string {
  const lines = [`# ${title || t("main.session.untitled")}`, ""];
  if (mark !== undefined) {
    // A copy-pasteable fingerprint inside an HTML comment: who exported this,
    // which conversation it was, when. `--` would end the comment early.
    const clean = (value: string) => value.replace(/--/g, "–").replace(/\s+/g, " ");
    lines.push(
      `<!-- kaelvik-export id=${clean(mark.id)}${mark.by === undefined ? "" : ` by=${clean(mark.by)}`} at=${at.toISOString()} -->`,
      "",
    );
  }
  lines.push(`> ${t("main.export.at", { at: at.toLocaleString(currentLocale()) })}`);
  if (mark?.by !== undefined) {
    lines.push(`> ${t("main.export.by", { by: mark.by, id: mark.id })}`);
  }
  lines.push("");
  for (const message of messages) {
    if (message.role === "user") {
      if (message.continuation === true) continue;
      const shown = message.content.replace(
        /\n\n<attached-file name="([^"]*)">[\s\S]*?<\/attached-file>/g,
        `\n\n${t("main.export.attachment", { name: "$1" })}`,
      );
      lines.push(`## ${t("main.export.user")}`, "", shown, "");
      if ((message.images?.length ?? 0) > 0)
        lines.push(t("main.export.images", { n: message.images?.length ?? 0 }), "");
    } else if (message.role === "assistant") {
      const text = message.content
        .flatMap((part) => (part.type === "text" ? [part.text] : []))
        .join("")
        .trim();
      const steps = message.content.flatMap((part) =>
        part.type === "tool_call"
          ? [`- ${part.name} ${JSON.stringify(part.arguments).slice(0, 200)}`]
          : [],
      );
      if (text !== "") lines.push("## Agent", "", text, "");
      if (steps.length > 0)
        lines.push(
          `<details><summary>${t("main.export.steps")}</summary>`,
          "",
          ...steps,
          "",
          "</details>",
          "",
        );
    } else {
      const excerpt = message.content.slice(0, 600);
      const mark = fence(excerpt);
      lines.push(
        `<details><summary>${t("main.export.toolResult", { name: message.toolName })}${message.isError ? t("main.export.failed") : ""}</summary>`,
        "",
        mark,
        excerpt + (message.content.length > 600 ? "\n…" : ""),
        mark,
        "",
        "</details>",
        "",
      );
    }
  }
  return lines.join("\n");
}
