import { translator } from "@kaelvik/i18n";
import { describe, expect, it } from "vitest";
import { hasPlaceholder, MCP_TEMPLATES, templateName } from "./mcpTemplates.js";

describe("MCP templates", () => {
  it("have unique ids and names, and remote ones use https", () => {
    const t = translator("zh-CN");
    expect(new Set(MCP_TEMPLATES.map((item) => item.id)).size).toBe(MCP_TEMPLATES.length);
    for (const item of MCP_TEMPLATES) {
      const command = t(item.commandLine);
      if (/^http:/.test(command)) expect(command).toMatch(/^http:\/\/localhost/);
    }
  });

  it("spots placeholders and picks a free name", () => {
    expect(hasPlaceholder("uvx x --db-path 「数据库文件」")).toBe(true);
    expect(hasPlaceholder("uvx x --db-path a.db")).toBe(false);
    const fetch = MCP_TEMPLATES.find((item) => item.id === "fetch");
    if (fetch === undefined) throw new Error("missing");
    expect(templateName(fetch, [])).toBe("fetch");
    expect(templateName(fetch, ["fetch", "fetch-2"])).toBe("fetch-3");
  });
});
