import type { ToolCall, ToolDefinition, ToolGateway, ToolOutcome } from "@kaelvik/engine";
import { rt } from "./text.js";

export const REMEMBER_TOOL: ToolDefinition = {
  name: "remember",
  description:
    "Write one durable fact into a memory file, so future sessions know it. With scope 'project' (the default) it is about this project: a non-obvious command, a convention, a decision and why. With scope 'user' it is about the person across all projects: their preferences, their way of working. Use it for what will matter again, not for anything already written down or anything about this one conversation.",
  parameters: {
    type: "object",
    properties: {
      text: { type: "string", description: "One line of knowledge, specific and checkable." },
      scope: {
        type: "string",
        enum: ["project", "user"],
        description:
          "'project' (default) remembers for this project only; 'user' remembers for the person in every project.",
      },
    },
    required: ["text"],
  },
};

const HEADING = "## Memory";

/**
 * Adds the `remember` tool. The fact goes to `path` — the project's own
 * instructions file, which `systemPrompt` already reads back — or, with
 * scope "user", to `userPath`, the person's own memory file outside the
 * workspace that the core accepts by name. Both go through the same
 * gateway, so the write is confined, audited and undoable like any other.
 * For the core's limits the tool answers to `file_edit`.
 */
export function withMemory(gateway: ToolGateway, path: string, userPath?: string): ToolGateway {
  const read = async (file: string) =>
    gateway.invoke(
      { id: "memory-read", name: "file_read", arguments: { path: file } },
      new AbortController().signal,
    );
  return {
    async list(): Promise<readonly ToolDefinition[]> {
      return (await gateway.list()).some((tool) => tool.name === "file_edit")
        ? [...(await gateway.list()), REMEMBER_TOOL]
        : gateway.list();
    },
    async invoke(call: ToolCall, signal: AbortSignal): Promise<ToolOutcome> {
      if (call.name !== REMEMBER_TOOL.name) return gateway.invoke(call, signal);
      const text = typeof call.arguments.text === "string" ? call.arguments.text.trim() : "";
      if (text === "" || text.includes("\n")) {
        return { content: "remember needs one line of text.", isError: true };
      }
      const scope = call.arguments.scope === "user" ? "user" : "project";
      if (scope === "user" && userPath === undefined) {
        return { content: "There is no user memory file on this host.", isError: true };
      }
      const target = scope === "user" ? (userPath as string) : path;
      const heading = scope === "user" ? "# Personal memory\n\n" : `${rt("rt.memory.heading")}\n\n`;
      const line = `- ${text}`;
      const found = await read(target);
      if (found.isError) {
        return gateway.invoke(
          {
            id: "memory-write",
            name: "file_write",
            arguments: { path: target, content: `${heading}${HEADING}\n${line}\n` },
          },
          signal,
        );
      }
      const tag = /^\[[^\]#]+#([A-Za-z0-9]+)\]/m.exec(found.content)?.[1];
      if (tag === undefined) {
        return { content: `Could not read the version tag of ${target}.`, isError: true };
      }
      // The last numbered line of the read window names where the file ends.
      const numbered = found.content.match(/^\d+:/gm);
      const lines = numbered === null ? 0 : Number(numbered.at(-1)?.slice(0, -1));
      const hasHeading = found.content.includes(HEADING);
      return gateway.invoke(
        {
          id: "memory-edit",
          name: "file_edit",
          arguments: {
            path: target,
            tag,
            edits: [
              {
                start_line: lines + 1,
                end_line: lines,
                content: hasHeading ? `${line}\n` : `\n${HEADING}\n${line}\n`,
              },
            ],
          },
        },
        signal,
      );
    },
  };
}
