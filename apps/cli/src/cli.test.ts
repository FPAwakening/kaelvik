import { spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { saveSession, sessionPath } from "./session.js";

/**
 * Drives the real command line: a throwaway project, a scripted model, and
 * the real security core binary. The child gets no TTY, so a request for
 * permission reads from the pipe we close: it must be refused, not granted.
 */
let model: Server;
let port = 0;
const seen: { tools: string[] }[] = [];
/** User message text the fake model received, one entry per request. */
const prompted: string[][] = [];
/** Bodies the fake OpenAI Responses endpoint received. */
const responsesCalls: Record<string, unknown>[] = [];
/** What the fake control plane saw: the bearer tokens requests carried. */
const gatewayCalls: { path: string; token: string | undefined }[] = [];
/** Replay batches the fake control plane accepted, and who sent them. */
const replayPosts: { token: string | undefined; body: unknown }[] = [];
/** Whether the fake policy asks hosts to record sessions. */
let recordSessionsPolicy = false;
/** Whether the fake control plane signs its policy with bytes the core must reject. */
let badPolicySignature = false;
const policyKeypair = generateKeyPairSync("ed25519");
const policyPublicKey = Buffer.from(
  (policyKeypair.publicKey.export({ format: "jwk" }) as { x?: string }).x ?? "",
  "base64url",
).toString("hex");

const reply = (
  text: string,
  calls: { name: string; arguments: Record<string, unknown> }[] = [],
) => {
  const body = {
    choices: [
      {
        delta: {
          content: text,
          tool_calls: calls.map((call, index) => ({
            index,
            id: `call_${index}`,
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
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      const path = request.url ?? "";
      // The fake control plane: device sign-in, the relayed model and policy endpoints.
      if (path === "/v1/auth/device/start") {
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            handle: "h1",
            userCode: "ABCD-1234",
            verificationUri: `http://127.0.0.1:${port}/verify`,
            interval: 1,
            expiresIn: 900,
          }),
        );
        return;
      }
      if (path === "/v1/auth/device/poll") {
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            status: "ok",
            token: "org-token-abc",
            expiresAt: Date.now() + 86_400_000,
            user: { id: "u1", login: "dev", name: "Dev", role: "member" },
          }),
        );
        return;
      }
      if (path === "/v1/policy/key") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ publicKey: policyPublicKey, fingerprint: "fp" }));
        return;
      }
      if (path.startsWith("/v1/policy/bundle")) {
        if (!recordSessionsPolicy) {
          response.statusCode = 404;
          response.end();
          return;
        }
        const bundle = JSON.stringify({
          version: 1,
          org: "test-org",
          issuedAt: Date.now(),
          expiresAt: Date.now() + 86_400_000,
          procedures: [],
          recordSessions: true,
        });
        response.setHeader("content-type", "application/json");
        const good = sign(null, Buffer.from(bundle, "utf8"), policyKeypair.privateKey).toString(
          "hex",
        );
        response.end(
          JSON.stringify({
            bundle,
            signature: badPolicySignature ? "00".repeat(64) : good,
          }),
        );
        return;
      }
      if (path === "/v1/replay/frames") {
        replayPosts.push({ token: request.headers.authorization, body: JSON.parse(body) });
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            accepted: (JSON.parse(body) as { frames: unknown[] }).frames.length,
            duplicates: 0,
          }),
        );
        return;
      }
      if (path === "/v1/llm/info") {
        gatewayCalls.push({ path, token: request.headers.authorization });
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ enabled: true, model: "org-model", contextTokens: 128_000 }));
        return;
      }
      if (path === "/v1/llm/chat/completions") {
        gatewayCalls.push({ path, token: request.headers.authorization });
        response.setHeader("content-type", "text/event-stream");
        response.end(reply("好的（经网关）。"));
        return;
      }
      if (path === "/v1/responses") {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        responsesCalls.push(parsed);
        const input = Array.isArray(parsed.input) ? parsed.input : [];
        const answered = input.some(
          (item) =>
            typeof item === "object" &&
            item !== null &&
            (item as { type?: string }).type === "function_call_output",
        );
        const event = (payload: unknown) =>
          `data: ${JSON.stringify(payload)}${String.fromCharCode(10).repeat(2)}`;
        const message = {
          id: answered ? "msg_done" : "msg_working",
          type: "message",
          status: "completed",
          role: "assistant",
          content: [
            {
              type: "output_text",
              text: answered ? "responses 完成" : "先读文件",
              annotations: [],
            },
          ],
        };
        let payload = "";
        if (!answered) {
          const reasoning = {
            id: "rs_cli",
            type: "reasoning",
            summary: [{ type: "summary_text", text: "需要读文件" }],
            encrypted_content: "encrypted-cli-reasoning",
          };
          const call = {
            id: "fc_cli",
            type: "function_call",
            status: "completed",
            call_id: "call_cli",
            name: "file_read",
            arguments: JSON.stringify({ path: "a.txt" }),
          };
          payload += event({ type: "response.reasoning_summary_text.delta", delta: "需要读文件" });
          payload += event({ type: "response.output_item.done", output_index: 0, item: reasoning });
          payload += event({ type: "response.output_text.delta", delta: "先读文件" });
          payload += event({ type: "response.output_item.done", output_index: 1, item: message });
          payload += event({ type: "response.output_item.done", output_index: 2, item: call });
        } else {
          payload += event({ type: "response.output_text.delta", delta: "responses 完成" });
          payload += event({ type: "response.output_item.done", output_index: 0, item: message });
        }
        payload += event({
          type: "response.completed",
          response: {
            output: [],
            usage: {
              input_tokens: 10,
              output_tokens: 4,
              input_tokens_details: { cached_tokens: 2 },
            },
          },
        });
        response.setHeader("content-type", "text/event-stream");
        response.end(payload);
        return;
      }
      if (body === "") {
        // e.g. the verification page a browser would open; nothing for the agent here.
        response.statusCode = 404;
        response.end();
        return;
      }
      const parsed = JSON.parse(body) as { messages: { role: string; content?: string }[] };
      const last = parsed.messages.at(-1);
      prompted.push(
        parsed.messages
          .filter((message) => message.role === "user")
          .map((message) => String(message.content ?? "")),
      );
      seen.push({
        tools:
          (parsed as { tools?: { function: { name: string } }[] }).tools?.map(
            (tool) => tool.function.name,
          ) ?? [],
      });
      response.setHeader("content-type", "text/event-stream");
      if (last?.role === "tool") {
        response.end(reply(`读到了：${String(last.content).slice(0, 60)}`));
      } else if (last?.content?.includes("读")) {
        response.end(reply("", [{ name: "file_read", arguments: { path: "a.txt" } }]));
      } else if (last?.content?.includes("跑")) {
        response.end(reply("", [{ name: "shell_run", arguments: { command: "node a.js" } }]));
      } else {
        response.end(reply("好的。"));
      }
    });
  });
  await new Promise<void>((resolvePromise) => model.listen(0, "127.0.0.1", resolvePromise));
  port = (model.address() as { port: number }).port;
});
afterAll(async () => {
  await new Promise((resolvePromise) => model.close(resolvePromise));
});

const dir = mkdtempSync(join(tmpdir(), "kaelvik-cli-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function run(
  args: string[],
  input?: string,
  extra: Record<string, string> = {},
): Promise<{ out: string; err: string; code: number | null }> {
  return new Promise((resolvePromise) => {
    const child = spawn(
      process.execPath,
      [resolve(__dirname, "..", "dist", "index.js"), dir, ...args],
      {
        env: {
          ...process.env,
          KAELVIK_LANG: "zh-CN",
          KAELVIK_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
          KAELVIK_MODEL_NAME: "fake",
          KAELVIK_MODEL_API_KEY: "none",
          ...extra,
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (err += chunk));
    child.on("close", (code) => resolvePromise({ out, err, code }));
    if (input !== undefined) child.stdin.write(input);
    child.stdin.end();
    setTimeout(() => child.kill(), 60_000);
  });
}

function startRpc(
  args: string[],
  extra: Record<string, string> = {},
): {
  send: (message: unknown) => void;
  wait: (
    predicate: (message: Record<string, unknown>) => boolean,
    description: string,
  ) => Promise<Record<string, unknown>>;
  close: Promise<number | null>;
  stop: () => void;
  stderr: () => string;
} {
  const child = spawn(
    process.execPath,
    [resolve(__dirname, "..", "dist", "index.js"), dir, ...args],
    {
      env: {
        ...process.env,
        KAELVIK_LANG: "zh-CN",
        KAELVIK_MODEL_BASE_URL: `http://127.0.0.1:${port}/v1`,
        KAELVIK_MODEL_NAME: "fake",
        KAELVIK_MODEL_API_KEY: "none",
        ...extra,
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const messages: Record<string, unknown>[] = [];
  const waiters: {
    predicate: (message: Record<string, unknown>) => boolean;
    resolve: (message: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
    description: string;
  }[] = [];
  let buffer = "";
  let err = "";
  const offer = (message: Record<string, unknown>) => {
    messages.push(message);
    for (let index = waiters.length - 1; index >= 0; index -= 1) {
      const waiter = waiters[index];
      if (waiter?.predicate(message)) {
        clearTimeout(waiter.timer);
        waiters.splice(index, 1);
        waiter.resolve(message);
      }
    }
  };
  child.stdout.on("data", (chunk) => {
    buffer += String(chunk);
    for (;;) {
      const end = buffer.indexOf("\n");
      if (end < 0) break;
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (line === "") continue;
      offer(JSON.parse(line) as Record<string, unknown>);
    }
  });
  child.stderr.on("data", (chunk) => {
    err += String(chunk);
  });
  let closed = false;
  const close = new Promise<number | null>((resolveClose) => {
    child.on("close", (code) => {
      closed = true;
      resolveClose(code);
    });
  });
  return {
    send: (message) => child.stdin.write(`${JSON.stringify(message)}\n`),
    stop: () => {
      if (!closed) child.kill();
    },
    wait: (predicate, description) =>
      new Promise((resolveWait, rejectWait) => {
        const foundMessage = messages.find(predicate);
        if (foundMessage !== undefined) {
          resolveWait(foundMessage);
          return;
        }
        const timer = setTimeout(() => {
          rejectWait(new Error(`timed out waiting for ${description}; stderr: ${err}`));
        }, 30_000);
        waiters.push({ predicate, resolve: resolveWait, reject: rejectWait, timer, description });
      }),
    close,
    stderr: () => err,
  };
}

describe("kaelvik on the command line", () => {
  it("runs a task against the real security core and reports the steps", async () => {
    writeFileSync(join(dir, "a.txt"), "swordfish\n");
    const { out, err, code } = await run(["-p", "读一下 a.txt 告诉我内容"]);
    expect(code).toBe(0);
    expect(out).toContain("读到了：");
    expect(err).toContain("→ file_read");
    expect(err).toMatch(/── 1 步 · \d+ 秒 ──/);
    // The core's tools, not a shortcut around it.
    expect(seen[0]?.tools).toContain("file_read");
    expect(seen[0]?.tools).toContain("shell_run");
  }, 90_000);

  it("asks for a command and refuses it when the person does not approve", async () => {
    writeFileSync(join(dir, "a.js"), "console.log(1)\n");
    const { err } = await run(["-p", "跑一下 a.js", "--ask"], "n\n");
    expect(err).toContain("需要批准 · shell_run");
    expect(err).toContain("node a.js");
    // Answered "n", so the command never ran and the tool result says so.
    expect(seen.at(-1)?.tools).toBeDefined();
    expect(err).toContain("✗");
  }, 90_000);

  it("refuses a command before approval for a confirmed personal memory rule", async () => {
    const home = mkdtempSync(join(tmpdir(), "kaelvik-cli-rules-"));
    try {
      writeFileSync(
        join(home, "memory-guard.json"),
        JSON.stringify({
          version: 1,
          scope: "user",
          rules: [
            {
              id: "r-reviewed",
              enabled: true,
              tool: "shell_run",
              equals: "node a.js",
              reason: "local-only-explanation",
            },
          ],
        }),
      );
      const result = await run(["-p", "跑一下 a.js", "--ask"], "y\n", { KAELVIK_HOME: home });
      expect(result.code).toBe(0);
      expect(result.err).not.toContain("需要批准");
      expect(result.out + result.err).toContain("r-reviewed");
      expect(result.out + result.err).not.toContain("local-only-explanation");
      const audit = readFileSync(join(home, "audit.jsonl"), "utf8");
      expect(
        audit
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line)),
      ).toContainEqual(
        expect.objectContaining({ tool: "memory_guard", target: "r-reviewed", decision: "denied" }),
      );
      expect(audit).not.toContain("local-only-explanation");
      expect(audit).not.toContain('"tool":"shell_run"');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);

  it("auto-approves confined commands by default and still audits them", async () => {
    const home = mkdtempSync(join(tmpdir(), "kaelvik-cli-home-"));
    try {
      const { out, err, code } = await run(["-p", "跑一下 a.js"], undefined, {
        KAELVIK_HOME: home,
      });
      expect(code).toBe(0);
      expect(err).not.toContain("需要批准");
      expect(out).toContain("1");
      const audit = readFileSync(join(home, "audit.jsonl"), "utf8");
      expect(audit).toContain('"tool":"shell_run"');
      expect(audit).toContain('"decision":"approved"');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);

  it("uses the OpenAI Responses protocol and replays encrypted reasoning with the tool chain", async () => {
    writeFileSync(join(dir, "a.txt"), "swordfish");
    responsesCalls.length = 0;
    const home = mkdtempSync(join(tmpdir(), "kaelvik-cli-responses-"));
    try {
      const { out, err, code } = await run(["-p", "读一下 a.txt 告诉我内容"], undefined, {
        KAELVIK_HOME: home,
        KAELVIK_MODEL_PROTOCOL: "openai-responses",
      });
      expect(code).toBe(0);
      expect(out).toContain("responses 完成");
      expect(err).toContain("→ file_read");
      expect(responsesCalls).toHaveLength(2);
      expect(responsesCalls[0]).toMatchObject({
        store: false,
        include: ["reasoning.encrypted_content"],
      });
      const firstTools = responsesCalls[0]?.tools as { type?: string; strict?: boolean }[];
      expect(firstTools.length).toBeGreaterThan(0);
      expect(firstTools.every((tool) => tool.type === "function" && tool.strict === false)).toBe(
        true,
      );
      const secondInput = responsesCalls[1]?.input as Record<string, unknown>[];
      expect(secondInput).toContainEqual(
        expect.objectContaining({
          type: "reasoning",
          encrypted_content: "encrypted-cli-reasoning",
        }),
      );
      expect(secondInput).toContainEqual(
        expect.objectContaining({
          type: "function_call_output",
          call_id: "call_cli",
          output: expect.stringContaining("swordfish"),
        }),
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);

  it("prints one JSON result with --output json and picks the conversation up with --resume", async () => {
    const home = mkdtempSync(join(tmpdir(), "kaelvik-home-"));
    try {
      const env = { HOME: home, USERPROFILE: home };
      const first = await run(
        ["-p", "读一下 a.txt 告诉我内容", "--output", "json"],
        undefined,
        env,
      );
      expect(first.code).toBe(0);
      const result = JSON.parse(first.out.trim()) as {
        result: string;
        reason: string;
        steps: number;
      };
      expect(result.result).toContain("读到了：");
      expect(result.reason).toBe("completed");
      expect(result.steps).toBe(1);

      const second = await run(["-p", "你好", "--resume"], undefined, env);
      expect(second.code).toBe(0);
      expect(second.err).toMatch(/已接上次的对话（\d+ 条消息）/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it("keeps tree sessions in the encrypted store across runs", async () => {
    const home = mkdtempSync(join(tmpdir(), "kaelvik-tree-home-"));
    try {
      const env = { KAELVIK_HOME: home };
      const first = await run([], "第一\n/clone\n/fork list\n/fork 1\n第三\n/tree\n/exit\n", env);
      expect(first.code).toBe(0);
      expect(first.err).toContain("已复制当前会话");
      expect(first.err).toContain("1. 第一");
      expect(first.err).toContain("已分叉并切换");
      expect(first.err).toContain("不会回滚文件改动");
      expect(first.err).toMatch(/会话分支树[\s\S]*3 个会话/);

      // The fork began before the first user message: when work continues on
      // it, the model does not receive that abandoned message.
      const last = prompted.at(-1) ?? [];
      expect(last).toContain("第三");
      expect(last).not.toContain("第一");

      const second = await run([], "/tree\n/tree 1\n/exit\n", env);
      expect(second.code).toBe(0);
      expect(second.err).toContain("3 个会话");
      expect(second.err).toMatch(/\n\s+2\./);
      expect(second.err).toContain("已切换到");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it("moves the legacy plaintext resume file into the encrypted store once", async () => {
    const home = mkdtempSync(join(tmpdir(), "kaelvik-legacy-session-"));
    try {
      saveSession(sessionPath(home, dir), dir, [
        { role: "user", content: "旧问题" },
        {
          role: "assistant",
          content: [{ type: "text", text: "旧回答" }],
          stopReason: "end",
          usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
        },
      ]);
      const env = { KAELVIK_HOME: home };
      const first = await run(["-p", "你好", "--resume"], undefined, env);
      expect(first.code).toBe(0);
      expect(first.err).toMatch(/已接上次的对话（2 条消息）/);

      rmSync(join(home, "sessions"), { recursive: true, force: true });
      const second = await run(["-p", "你好", "--resume"], undefined, env);
      expect(second.code).toBe(0);
      expect(second.err).toMatch(/已接上次的对话（4 条消息）/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it("inspects the active archived result locally without contacting the model", async () => {
    const home = mkdtempSync(join(tmpdir(), "kaelvik-context-inspection-"));
    try {
      const calls = seen.length;
      saveSession(sessionPath(home, dir), dir, [
        { role: "user", content: "Check the inventory." },
        {
          role: "assistant",
          content: [
            { type: "tool_call", name: "file_read", id: "a", arguments: { path: "inventory.txt" } },
          ],
          stopReason: "tool_calls",
          usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
        },
        {
          role: "tool",
          toolCallId: "a",
          toolName: "file_read",
          isError: false,
          content: `${"a".repeat(40001)}original-inventory-tail`,
        },
      ]);
      const compacted = await run(["--resume"], "/compact\n/exit\n", { KAELVIK_HOME: home });
      expect(compacted.code).toBe(0);
      expect(seen).toHaveLength(calls + 1);
      const result = await run(
        ["--resume"],
        "/context\n/context 2 40001\n/clear\n/context 2 40001\n/exit\n",
        { KAELVIK_HOME: home },
      );
      expect(result.code).toBe(0);
      expect(result.err).toContain("original-inventory-tail");
      expect(result.err).toContain("上次压缩");
      expect(result.err.match(/original-inventory-tail/g)).toHaveLength(1);
      expect(seen).toHaveLength(calls + 1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it("streams stable machine events with --json", async () => {
    writeFileSync(join(dir, "a.txt"), "swordfish\n");
    const home = mkdtempSync(join(tmpdir(), "kaelvik-json-home-"));
    try {
      const { out, code } = await run(["-p", "读一下 a.txt 告诉我内容", "--json"], undefined, {
        KAELVIK_HOME: home,
      });
      expect(code).toBe(0);
      const events = out
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(events[0]).toMatchObject({ type: "start", workspace: dir, model: "fake" });
      expect(
        events.some((event) => event.type === "tool_start" && event.name === "file_read"),
      ).toBe(true);
      expect(events.some((event) => event.type === "tool_end" && event.name === "file_read")).toBe(
        true,
      );
      const result = events.at(-1);
      expect(result).toMatchObject({ type: "result", reason: "completed", steps: 1 });
      expect(String(result?.result)).toContain("读到了：");
      // The answer reaches stdout only as JSON fields, never as a bare text stream.
      expect(out.trim().startsWith("读到了")).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);

  it("serves prompts, events and approvals over line-delimited JSON-RPC", async () => {
    writeFileSync(join(dir, "a.js"), "console.log(1)\n");
    const home = mkdtempSync(join(tmpdir(), "kaelvik-rpc-home-"));
    const client = startRpc(["--rpc", "--ask"], { KAELVIK_HOME: home });
    try {
      client.send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
      const initialized = await client.wait(
        (message) => message.id === 1,
        "the initialize response",
      );
      expect(initialized.result).toMatchObject({ protocolVersion: 1, workspace: dir });

      client.send({ jsonrpc: "2.0", id: 2, method: "prompt", params: { text: "跑一下 a.js" } });
      const started = await client.wait((message) => message.id === 2, "the prompt response");
      const runId = (started.result as { runId?: string } | undefined)?.runId;
      expect(typeof runId).toBe("string");

      const approval = await client.wait(
        (message) => message.method === "approval/request",
        "the approval request",
      );
      const approvalParams = approval.params as { id?: string; request?: { tool?: string } };
      expect(approvalParams.request?.tool).toBe("shell_run");
      client.send({
        jsonrpc: "2.0",
        id: 3,
        method: "approve",
        params: { id: approvalParams.id, approved: true, scope: "once" },
      });
      await client.wait((message) => message.id === 3, "the approval response");

      const finished = await client.wait(
        (message) =>
          message.method === "agent/event" &&
          (message.params as { event?: { type?: string } } | undefined)?.event?.type === "result",
        "the final result event",
      );
      const finishedParams = finished.params as {
        runId?: string;
        event?: { reason?: string; result?: string };
      };
      expect(finishedParams.runId).toBe(runId);
      expect(finishedParams.event?.reason).toBe("completed");
      expect(finishedParams.event?.result).toContain("读到了");

      client.send({ jsonrpc: "2.0", id: 4, method: "shutdown", params: {} });
      await client.wait((message) => message.id === 4, "the shutdown response");
      expect(await client.close).toBe(0);
    } finally {
      client.stop();
      rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);

  it("cancels an active run over JSON-RPC", async () => {
    writeFileSync(join(dir, "a.js"), "setInterval(() => {}, 1000)\n");
    const home = mkdtempSync(join(tmpdir(), "kaelvik-rpc-cancel-home-"));
    const client = startRpc(["--rpc"], { KAELVIK_HOME: home });
    try {
      client.send({ jsonrpc: "2.0", id: 1, method: "prompt", params: { text: "跑一下 a.js" } });
      const started = await client.wait((message) => message.id === 1, "the prompt response");
      const runId = (started.result as { runId?: string } | undefined)?.runId;
      await client.wait(
        (message) =>
          message.method === "agent/event" &&
          (message.params as { event?: { type?: string; name?: string } } | undefined)?.event
            ?.type === "tool_start" &&
          (message.params as { event?: { name?: string } } | undefined)?.event?.name ===
            "shell_run",
        "the long-running command to start",
      );
      client.send({ jsonrpc: "2.0", id: 2, method: "cancel", params: { runId } });
      const cancelled = await client.wait((message) => message.id === 2, "the cancel response");
      expect(cancelled.result).toMatchObject({ cancelled: true });
      const finished = await client.wait(
        (message) =>
          message.method === "agent/event" &&
          (message.params as { event?: { type?: string } } | undefined)?.event?.type === "result",
        "the cancelled result",
      );
      expect((finished.params as { event?: { reason?: string } } | undefined)?.event?.reason).toBe(
        "aborted",
      );
      client.send({ jsonrpc: "2.0", id: 3, method: "shutdown", params: {} });
      await client.wait((message) => message.id === 3, "the shutdown response");
      expect(await client.close).toBe(0);
    } finally {
      client.stop();
      writeFileSync(join(dir, "a.js"), "console.log(1)\n");
      rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);

  it("logs in with a device code, then runs tasks through the organization's gateway", async () => {
    const home = mkdtempSync(join(tmpdir(), "kaelvik-home-"));
    try {
      const env = { HOME: home, USERPROFILE: home };
      // `login` takes the server address instead of a directory, so it is spawned directly.
      const login = await new Promise<{ out: string; err: string; code: number | null }>(
        (resolvePromise) => {
          const child = spawn(
            process.execPath,
            [resolve(__dirname, "..", "dist", "index.js"), "login", `http://127.0.0.1:${port}`],
            {
              env: { ...process.env, KAELVIK_LANG: "zh-CN", ...env },
              stdio: ["pipe", "pipe", "pipe"],
            },
          );
          let out = "";
          let err = "";
          child.stdout.on("data", (chunk) => (out += chunk));
          child.stderr.on("data", (chunk) => (err += chunk));
          child.on("close", (code) => resolvePromise({ out, err, code }));
          setTimeout(() => child.kill(), 30_000);
        },
      );
      expect(login.code).toBe(0);
      expect(login.err).toContain("ABCD-1234");
      expect(login.err).toContain("已登录");
      expect(login.err).toContain("Dev");

      // With the session saved, no KAELVIK_MODEL_* is needed: the gateway answers.
      const ran = await run(["-p", "你好"], undefined, {
        ...env,
        KAELVIK_MODEL_BASE_URL: "",
        KAELVIK_MODEL_NAME: "",
        KAELVIK_MODEL_API_KEY: "",
      });
      expect(ran.code).toBe(0);
      expect(ran.out).toContain("好的（经网关）。");
      const chat = gatewayCalls.find((call) => call.path === "/v1/llm/chat/completions");
      expect(chat?.token).toBe("Bearer org-token-abc");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);

  it("uploads the verified session stream when the signed policy records sessions", async () => {
    const home = mkdtempSync(join(tmpdir(), "kaelvik-home-"));
    replayPosts.length = 0;
    recordSessionsPolicy = true;
    try {
      mkdirSync(home, { recursive: true });
      writeFileSync(
        join(home, "credentials.json"),
        JSON.stringify({
          server: `http://127.0.0.1:${port}`,
          token: "org-token-abc",
          expiresAt: Date.now() + 86_400_000,
          user: { id: "u1", login: "dev", name: "Dev", role: "member" },
          policyKey: policyPublicKey,
        }),
      );
      const ran = await run(["-p", "你好", "--output", "json"], undefined, {
        KAELVIK_HOME: home,
        KAELVIK_MODEL_BASE_URL: "",
        KAELVIK_MODEL_NAME: "",
        KAELVIK_MODEL_API_KEY: "",
      });
      expect(ran.code).toBe(0);
      expect(replayPosts.length).toBeGreaterThan(0);
      expect(replayPosts.every((post) => post.token === "Bearer org-token-abc")).toBe(true);
      const frames = replayPosts.flatMap(
        (post) => (post.body as { frames: { seq: number; kind: string; body: unknown }[] }).frames,
      );
      expect(frames.map((frame) => frame.seq)).toEqual(
        Array.from({ length: frames.length }, (_, index) => index),
      );
      const text = JSON.stringify(frames);
      expect(text).toContain("你好");
      expect(text).toContain("好的（经网关）。");

      // Clearing the model's context is a rewind in the append-only stream,
      // not a silent fork: the next task continues after the truncate record.
      replayPosts.length = 0;
      const interactiveRun = await run([], "第一次\n/clear\n第二次\n/exit\n", {
        KAELVIK_HOME: home,
        KAELVIK_MODEL_BASE_URL: "",
        KAELVIK_MODEL_NAME: "",
        KAELVIK_MODEL_API_KEY: "",
      });
      expect(interactiveRun.code).toBe(0);
      const clearedFrames = replayPosts.flatMap(
        (post) => (post.body as { frames: { seq: number; kind: string; body: unknown }[] }).frames,
      );
      expect(clearedFrames.map((frame) => frame.seq)).toEqual(
        Array.from({ length: clearedFrames.length }, (_, index) => index),
      );
      expect(
        clearedFrames.some(
          (frame) =>
            frame.kind === "system_note" && (frame.body as { note?: string }).note === "rewound",
        ),
      ).toBe(true);
      const clearedText = JSON.stringify(clearedFrames);
      expect(clearedText).toContain("第一次");
      expect(clearedText).toContain("第二次");
    } finally {
      recordSessionsPolicy = false;
      rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);

  it("does not keep a fresh policy bundle the core rejects", async () => {
    const home = mkdtempSync(join(tmpdir(), "kaelvik-home-"));
    recordSessionsPolicy = true;
    badPolicySignature = true;
    try {
      mkdirSync(home, { recursive: true });
      writeFileSync(
        join(home, "credentials.json"),
        JSON.stringify({
          server: `http://127.0.0.1:${port}`,
          token: "org-token-abc",
          expiresAt: Date.now() + 86_400_000,
          user: { id: "u1", login: "dev", name: "Dev", role: "member" },
          policyKey: policyPublicKey,
        }),
      );
      const ran = await run(["-p", "你好"], undefined, {
        KAELVIK_HOME: home,
        KAELVIK_MODEL_BASE_URL: "",
        KAELVIK_MODEL_NAME: "",
        KAELVIK_MODEL_API_KEY: "",
      });
      expect(ran.code).toBe(0);
      expect(existsSync(join(home, "policy.json"))).toBe(false);
    } finally {
      recordSessionsPolicy = false;
      badPolicySignature = false;
      rmSync(home, { recursive: true, force: true });
    }
  }, 90_000);

  it("answers built-in commands interactively, even when the lines arrive before the prompt", async () => {
    const asked = seen.length;
    const { err, code } = await run([], "/help\n/cost\n/clear\n/compact\n/model\n/exit\n");
    expect(code).toBe(0);
    expect(err).toContain("可用的 / 命令：");
    expect(err).toContain("/compact");
    expect(err).toContain("本会话还没有完成的请求。");
    expect(err).toContain("已清空本会话");
    expect(err).toContain("对话还很短，不需要压缩。");
    expect(err).toContain("当前模型：fake");
    // None of them reached the model.
    expect(seen.length).toBe(asked);
  }, 90_000);
});
