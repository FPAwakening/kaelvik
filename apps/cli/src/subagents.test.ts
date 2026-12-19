import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Writable subagents on the real command line and security core, the way an
 * unattended task runs: the scripted model splits the work into two delegates
 * in one turn, each works and is verified in its own worktree (one fixes its
 * own failure), the conversation merges both and its own checks pass.
 */
type Call = { name: string; arguments: Record<string, unknown> };
type Body = { messages: { role: string; content?: unknown }[] };

let model: Server;
let port = 0;
let script: (body: Body) => { text?: string; calls?: Call[] } = () => ({ text: "好的。" });
const requests: Body[] = [];

const sse = (turn: { text?: string; calls?: Call[] }) => {
  const calls = turn.calls ?? [];
  const body = {
    choices: [
      {
        delta: {
          content: turn.text ?? "",
          tool_calls: calls.map((call, index) => ({
            index,
            id: `call_${requests.length}_${index}`,
            function: { name: call.name, arguments: JSON.stringify(call.arguments) },
          })),
        },
        finish_reason: calls.length > 0 ? "tool_calls" : "stop",
      },
    ],
  };
  return `data: ${JSON.stringify(body)}\n\ndata: [DONE]\n\n`;
};

beforeAll(async () => {
  model = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const body = JSON.parse(raw) as Body;
      requests.push(body);
      response.setHeader("content-type", "text/event-stream");
      response.end(sse(script(body)));
    });
  });
  await new Promise<void>((done) => model.listen(0, "127.0.0.1", done));
  port = (model.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise((done) => model.close(done));
});

function run(dir: string, args: string[], home: string) {
  return new Promise<{ out: string; err: string; code: number | null }>((done) => {
    const child = spawn(
      process.execPath,
      [resolve(__dirname, "..", "dist", "index.js"), dir, ...args],
      {
        env: {
          ...process.env,
          KAELVIK_HOME: home,
          KAELVIK_LANG: "zh-CN",
          KAELVIK_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
          KAELVIK_MODEL_NAME: "fake",
          KAELVIK_MODEL_API_KEY: "none",
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("close", (code) => done({ out, err, code }));
    // Where the platform cannot confine commands a check is asked about: allow it.
    child.stdin.write("y\ny\ny\ny\ny\ny\n");
    child.stdin.end();
    setTimeout(() => child.kill(), 90_000);
  });
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** A git project whose test passes only when one.js returns 1 and two.js returns 2, where they exist. */
function project() {
  const dir = mkdtempSync(join(tmpdir(), "kaelvik-cli-sub-"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "parts", private: true, scripts: { test: "node test.cjs" } }),
  );
  writeFileSync(
    join(dir, "test.cjs"),
    'const fs = require("fs");\nfor (const [file, want] of [["one.js", 1], ["two.js", 2]]) {\n  if (!fs.existsSync(file)) continue;\n  const got = require("./" + file)();\n  if (got !== want) { console.error("FAIL " + file + ": expected " + want + ", got " + got); process.exit(1); }\n}\nconsole.log("ok");\n',
  );
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@example.com");
  git(dir, "config", "user.name", "t");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

const text = (message: { content?: unknown } | undefined) =>
  typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
const tagOf = (body: Body, file: string) => {
  for (const message of [...body.messages].reverse()) {
    const match = text(message).match(new RegExp(`\\[${file.replace(".", "\\.")}#([0-9a-f]+)\\]`));
    if (match !== null) return match[1];
  }
  return undefined;
};
/** The tool results since the model last spoke. */
const latestResults = (body: Body) => {
  const out: string[] = [];
  for (const message of [...body.messages].reverse()) {
    if (message.role !== "tool") break;
    out.push(text(message));
  }
  return out;
};

describe("writable subagents on the command line", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it("split a task into parallel delegates, each verified in its own worktree, then merge and verify the whole", async () => {
    const dir = project();
    const home = mkdtempSync(join(tmpdir(), "kaelvik-home-"));
    dirs.push(dir, home);
    requests.length = 0;
    const started: string[] = [];
    script = (body) => {
      const task = text(body.messages.find((message) => message.role === "user"));
      const last = body.messages.at(-1);
      if (task.includes("PART-ONE")) {
        if (last?.role === "user" && text(last).includes("Automatic verification failed")) {
          return {
            calls: [
              {
                name: "file_write",
                arguments: {
                  path: "one.js",
                  content: "module.exports = () => 1;\n",
                  tag: tagOf(body, "one.js"),
                },
              },
            ],
          };
        }
        if (last?.role === "tool") return { text: "one.js written." };
        started.push("one");
        return {
          calls: [
            {
              name: "file_write",
              arguments: { path: "one.js", content: "module.exports = () => 0;\n" },
            },
          ],
        };
      }
      if (task.includes("PART-TWO")) {
        if (last?.role === "tool") return { text: "two.js written." };
        started.push("two");
        return {
          calls: [
            {
              name: "file_write",
              arguments: { path: "two.js", content: "module.exports = () => 2;\n" },
            },
          ],
        };
      }
      // The conversation itself.
      const results = latestResults(body);
      const ids = results.flatMap((result) =>
        [...result.matchAll(/\[delegate (sa-[0-9a-f]{8})/g)].map((m) => m[1]),
      );
      if (ids.length > 0) {
        return { calls: ids.map((id) => ({ name: "subagent_merge", arguments: { id } })) };
      }
      if (
        results.length > 0 ||
        (last?.role === "user" && text(last).includes("Automatic verification"))
      ) {
        return { text: "两部分都合并好了。" };
      }
      return {
        calls: [
          {
            name: "delegate",
            arguments: {
              task: "PART-ONE: create one.js exporting a function that returns 1; run npm test.",
              title: "one",
            },
          },
          {
            name: "delegate",
            arguments: {
              task: "PART-TWO: create two.js exporting a function that returns 2; run npm test.",
              title: "two",
            },
          },
        ],
      };
    };
    const { out, err, code } = await run(dir, ["-p", "分两部分完成", "--output", "json"], home);
    expect(code, err).toBe(0);
    const result = JSON.parse(out.trim()) as {
      reason: string;
      verification?: { status: string };
      subagents?: {
        id: string;
        title: string;
        state: string;
        files: string[];
        verification?: { status: string; round: number };
      }[];
    };
    expect(result.reason).toBe("completed");
    expect(started.sort()).toEqual(["one", "two"]);
    const byTitle = new Map((result.subagents ?? []).map((item) => [item.title, item]));
    expect(byTitle.get("one")).toMatchObject({ state: "merged", files: ["one.js"] });
    expect(byTitle.get("one")?.verification).toMatchObject({ status: "passed", round: 2 });
    expect(byTitle.get("two")).toMatchObject({ state: "merged", files: ["two.js"] });
    expect(byTitle.get("two")?.verification).toMatchObject({ status: "passed", round: 1 });
    // The merged result is checked again as the conversation's own change.
    expect(result.verification).toMatchObject({ status: "passed" });
    expect(readFileSync(join(dir, "one.js"), "utf8")).toBe("module.exports = () => 1;\n");
    expect(readFileSync(join(dir, "two.js"), "utf8")).toBe("module.exports = () => 2;\n");
    // The parent saw each delegate's verification, the failing one's fix included.
    const told = requests
      .flatMap((body) => body.messages)
      .filter((message) => message.role === "tool")
      .map(text)
      .join("\n");
    expect(told).toContain("PASSED on check 2 after 1 fix round");
    // Every subagent's checks and decisions are on the one audit record, under its own id.
    const audit = readFileSync(join(home, "audit.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, string>);
    const one = byTitle.get("one")?.id ?? "";
    expect(audit.some((entry) => entry.agent === one && entry.tool === "verify")).toBe(true);
    expect(
      audit
        .filter((entry) => entry.tool === "subagent" && entry.target === one)
        .map((entry) => entry.decision),
    ).toEqual(["started", "finished", "merged"]);
    expect(err).toContain("子 agent");
  }, 180_000);

  it("offers no delegate with --subagents 0", async () => {
    const dir = project();
    const home = mkdtempSync(join(tmpdir(), "kaelvik-home-"));
    dirs.push(dir, home);
    script = (body) =>
      body.messages.at(-1)?.role === "tool"
        ? { text: "好。" }
        : { calls: [{ name: "delegate", arguments: { task: "PART-TWO: write two.js" } }] };
    const { out, code } = await run(
      dir,
      ["-p", "试试", "--output", "json", "--subagents", "0"],
      home,
    );
    expect(code).toBe(0);
    expect(JSON.parse(out.trim())).not.toHaveProperty("subagents");
    expect(existsSync(join(dir, "two.js"))).toBe(false);
  }, 120_000);
});
