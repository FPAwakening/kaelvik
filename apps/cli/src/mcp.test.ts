import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadMcpServers, orgMcpServers } from "./mcp.js";

const home = mkdtempSync(join(tmpdir(), "mcp-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const write = (data: unknown) =>
  writeFileSync(join(home, "mcp.json"), typeof data === "string" ? data : JSON.stringify(data));

describe("loadMcpServers", () => {
  it("returns empty for a missing file", () => {
    rmSync(join(home, "mcp.json"), { force: true });
    expect(loadMcpServers(home)).toEqual({ servers: [], problems: [] });
  });

  it("parses valid entries and skips disabled ones", () => {
    write({
      servers: [
        {
          name: "fs",
          command: "npx -y @modelcontextprotocol/server-filesystem /tmp",
          enabled: true,
        },
        { name: "off", command: "x", enabled: false },
        {
          name: "remote",
          command: "https://mcp.example.com/mcp",
          env: { Authorization: "Bearer t" },
        },
      ],
    });
    const { servers, problems } = loadMcpServers(home);
    expect(problems).toEqual([]);
    expect(servers.map((s) => s.name)).toEqual(["fs", "remote"]);
    // a whole command line splits into program + args
    expect(servers[0]?.command).toBe("npx");
    expect(servers[0]?.args).toEqual(["-y", "@modelcontextprotocol/server-filesystem", "/tmp"]);
    expect(servers[1]?.env).toEqual({ Authorization: "Bearer t" });
  });

  it("reports malformed entries by position and keeps the good ones", () => {
    write({
      servers: [
        "junk",
        { name: "", command: "x" },
        { name: "ok", command: "srv", args: ["-y"], scope: { dir: "subdir", network: ["a.com"] } },
        { name: "badargs", command: "x", args: [1] },
      ],
    });
    const { servers, problems } = loadMcpServers(home);
    expect(servers.map((s) => s.name)).toEqual(["ok"]);
    expect(servers[0]?.scope).toEqual({ dir: "subdir", network: ["a.com"] });
    expect(problems.length).toBe(3);
  });
});

describe("orgMcpServers", () => {
  const declared = [
    { name: "local", command: '"C:\\Tools\\srv.exe" --flag', dir: "sub", network: ["api.x.com"] },
    { name: "erp", command: "https://mcp.erp.example/mcp", identity: "user" as const },
    { name: "broken", command: "" },
  ];

  it("splits command lines, scopes local servers, wires connector headers for identity:user", () => {
    const mintCalls: string[] = [];
    const specs = orgMcpServers(declared, async (server) => {
      mintCalls.push(server);
      return { token: "tok", expiresAt: Date.now() + 900_000 };
    });
    expect(specs.map((s) => s.id)).toEqual(["org-local", "org-erp"]);
    const local = specs[0];
    expect(local?.command).toBe("C:\\Tools\\srv.exe");
    expect(local?.args).toEqual(["--flag"]);
    expect(local?.scope).toEqual({ dir: "sub", network: ["api.x.com"] });
    const erp = specs[1];
    expect(erp?.headers).toBeDefined();
    expect(erp?.scope).toBeUndefined(); // remote ignores scope
  });

  it("omits connector headers when no mint is available", () => {
    const specs = orgMcpServers(declared, undefined);
    expect(specs[1]?.headers).toBeUndefined();
  });
});
