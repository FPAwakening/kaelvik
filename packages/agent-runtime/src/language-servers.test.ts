import type { LspServerStatus, LspStatus } from "@kaelvik/agent-runtime";
import { describe, expect, it } from "vitest";
import { coreConfig, mergeStatus, parseLanguageServers } from "./language-servers.js";

describe("language-server settings", () => {
  it("keeps only what differs from the defaults and hands the core its form", () => {
    const parsed = parseLanguageServers({
      enabled: true,
      diagnosticsOnEdit: false,
      servers: [
        { language: "python", command: " pylsp ", enabled: true },
        { language: "java", command: "", enabled: false },
        { language: "go", command: "", enabled: true },
      ],
    });
    expect(parsed).toEqual({
      enabled: true,
      diagnosticsOnEdit: false,
      servers: [
        { language: "python", command: "pylsp", enabled: true },
        { language: "java", command: "", enabled: false },
      ],
    });
    expect(coreConfig(parsed as Exclude<typeof parsed, string>)).toEqual({
      enabled: true,
      diagnosticsOnEdit: false,
      servers: [
        { language: "python", command: "pylsp", enabled: true },
        { language: "java", enabled: false },
      ],
    });
  });

  it("refuses unknown languages, repeats and commands over several lines", () => {
    expect(parseLanguageServers({ servers: [{ language: "cobol", command: "x" }] })).toMatch(
      "不认识",
    );
    expect(
      parseLanguageServers({
        servers: [
          { language: "go", command: "a" },
          { language: "go", command: "b" },
        ],
      }),
    ).toMatch("两次");
    expect(
      parseLanguageServers({ servers: [{ language: "go", command: "gopls\nrm -rf /" }] }),
    ).toMatch("一行");
    expect(parseLanguageServers(null)).toMatch("格式");
  });

  it("shows one row per language, the liveliest state and how many conversations run it", () => {
    const server = (state: LspServerStatus["state"], restarts = 0): LspServerStatus => ({
      language: "rust",
      label: "Rust",
      extensions: ["rs"],
      commands: ["rust-analyzer"],
      enabled: true,
      installed: true,
      approved: state === "running",
      restarts,
      state,
      program: "/usr/bin/rust-analyzer",
    });
    const report = (...servers: LspServerStatus[]): LspStatus => ({
      enabled: true,
      diagnosticsOnEdit: true,
      diagnosticsWaitMs: 4000,
      idleSeconds: 600,
      servers,
    });
    const rows = mergeStatus([
      report(server("available")),
      report(server("running", 1)),
      report(server("running")),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ language: "rust", state: "running", running: 2, restarts: 1 });
    expect(mergeStatus([])).toEqual([]);
  });
});
