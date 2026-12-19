import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The automatic verification loop on the real command line and security core:
 * the scripted model writes a broken file, the project's test fails, the
 * failure comes back to the model, and it either fixes it or runs out of rounds.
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

/** A project whose test passes only when calc.js adds. */
function project() {
  const dir = mkdtempSync(join(tmpdir(), "kaelvik-cli-verify-"));
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "calc", private: true, scripts: { test: "node test.cjs" } }),
  );
  writeFileSync(
    join(dir, "test.cjs"),
    'const add = require("./calc.js");\nif (add(2, 2) !== 4) { console.error("FAIL add: expected 4, got " + add(2, 2)); process.exit(1); }\nconsole.log("ok");\n',
  );
  return dir;
}

const lastTag = (body: Body) => {
  for (const message of [...body.messages].reverse()) {
    const match = String(message.content ?? "").match(/\[calc\.js#([0-9a-f]+)\]/);
    if (match !== null) return match[1];
  }
  return undefined;
};
const broken = "module.exports = (a, b) => a - b;\n";
const fixed = "module.exports = (a, b) => a + b;\n";

describe("automatic verification on the command line", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it("edits, sees the test fail, fixes it and finishes with the checks passing", async () => {
    const dir = project();
    const home = mkdtempSync(join(tmpdir(), "kaelvik-home-"));
    dirs.push(dir, home);
    requests.length = 0;
    script = (body) => {
      const last = body.messages.at(-1);
      const text = String(last?.content ?? "");
      if (last?.role === "user" && text.includes("Automatic verification failed")) {
        return {
          calls: [
            {
              name: "file_write",
              arguments: { path: "calc.js", content: fixed, tag: lastTag(body) },
            },
          ],
        };
      }
      if (last?.role === "tool") return { text: "写好了。" };
      return { calls: [{ name: "file_write", arguments: { path: "calc.js", content: broken } }] };
    };
    const { out, err, code } = await run(dir, ["-p", "写一个 add 函数", "--output", "json"], home);
    expect(code, err).toBe(0);
    const result = JSON.parse(out.trim()) as {
      reason: string;
      verification?: {
        status: string;
        round: number;
        commands: { command: string; status: string }[];
      };
    };
    expect(result.reason).toBe("completed");
    expect(result.verification).toMatchObject({ status: "passed", round: 2 });
    expect(result.verification?.commands[0]?.command).toBe("npm run test");
    expect(readFileSync(join(dir, "calc.js"), "utf8")).toBe(fixed);
    // The model was shown the failing output, shortened, as a message it had to act on.
    const handedBack = requests.find((body) =>
      String(body.messages.at(-1)?.content ?? "").includes("Automatic verification failed"),
    );
    expect(String(handedBack?.messages.at(-1)?.content)).toContain("FAIL add: expected 4, got 0");
    expect(err).toContain("自动验证（第 1 次）");
    expect(err).toContain("验证通过");
    // Each check is on the audit record.
    const audit = readFileSync(join(home, "audit.jsonl"), "utf8");
    expect(audit).toMatch(/"decision":"failed".*"tool":"verify"/);
    expect(audit).toMatch(/"decision":"passed".*"tool":"verify"/);
  }, 120_000);

  it("stops after the configured rounds and says the checks still fail", async () => {
    const dir = project();
    const home = mkdtempSync(join(tmpdir(), "kaelvik-home-"));
    dirs.push(dir, home);
    requests.length = 0;
    script = (body) => {
      const last = body.messages.at(-1);
      const text = String(last?.content ?? "");
      if (last?.role === "user" && text.includes("Automatic verification failed")) {
        // Keeps "fixing" without getting it right.
        return {
          calls: [
            {
              name: "file_write",
              arguments: { path: "calc.js", content: `${broken}// try\n`, tag: lastTag(body) },
            },
          ],
        };
      }
      if (last?.role === "tool") return { text: "改好了。" };
      return { calls: [{ name: "file_write", arguments: { path: "calc.js", content: broken } }] };
    };
    const { out, err, code } = await run(
      dir,
      ["-p", "写一个 add 函数", "--output", "json", "--verify-rounds", "1"],
      home,
    );
    expect(code, err).toBe(0);
    const result = JSON.parse(out.trim()) as {
      verification?: { status: string; round: number; final: boolean; note?: string };
    };
    expect(result.verification).toMatchObject({ status: "failed", round: 2, final: true });
    expect(result.verification?.note).toContain("已自动修复 1 轮");
    const handedBack = requests.filter((body) =>
      String(body.messages.at(-1)?.content ?? "").includes("Automatic verification failed"),
    );
    expect(handedBack).toHaveLength(1);
    expect(err).toContain("自动验证：未通过");
  }, 120_000);

  it("does not verify with --no-verify", async () => {
    const dir = project();
    const home = mkdtempSync(join(tmpdir(), "kaelvik-home-"));
    dirs.push(dir, home);
    script = (body) =>
      body.messages.at(-1)?.role === "tool"
        ? { text: "写好了。" }
        : { calls: [{ name: "file_write", arguments: { path: "calc.js", content: broken } }] };
    const { out, code } = await run(dir, ["-p", "写", "--output", "json", "--no-verify"], home);
    expect(code).toBe(0);
    expect(JSON.parse(out.trim())).not.toHaveProperty("verification");
  }, 120_000);
});
