import type { ModelClient, ModelRequest, ToolGateway } from "@kaelvik/engine";
import { Redactor } from "@kaelvik/protocol";
import { describe, expect, it } from "vitest";
import { guardModel, scrubRequest, spansForNotice, withDemask } from "./dlp.js";

const SECRET = `sk-${"x9Y8".repeat(9)}`;
const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 };
const saying = (text: string, seen: ModelRequest[] = []): ModelClient => ({
  vision: true,
  name: "fake",
  async *stream(request) {
    seen.push(request);
    yield { type: "text_delta", text };
    yield { type: "finish", stopReason: "end", usage };
  },
});
const signal = new AbortController().signal;

const request: ModelRequest = {
  system: `You keep ${SECRET} to yourself.`,
  messages: [
    { role: "user", content: `the token is ${SECRET}, mail me@corp.cn` },
    {
      role: "assistant",
      content: [
        { type: "text", text: `found ${SECRET}` },
        {
          type: "tool_call",
          id: "1",
          name: "file_read",
          arguments: { path: ".env", note: SECRET },
        },
      ],
      stopReason: "tool_calls",
      usage,
    },
    {
      role: "tool",
      toolCallId: "1",
      toolName: "file_read",
      isError: false,
      content: `export KEY=${SECRET}`,
    },
  ],
  tools: [],
};

describe("scrubRequest", () => {
  it("masks what the person and the tools gave, not the model's own words", async () => {
    const { request: out, count } = scrubRequest(request);
    const sent = JSON.stringify(out);
    // system, the user's turn and the tool result are masked…
    expect(sent).not.toContain("me@corp.cn");
    expect(out.system).not.toContain(SECRET);
    expect(out.messages[0]?.content).not.toContain(SECRET);
    expect(out.messages[2]?.content).not.toContain(SECRET);
    // …but an assistant message is the model's own echo — the tool results it
    // answered were already scrubbed — so it passes through untouched: text,
    // call arguments and all.
    expect(JSON.stringify(out.messages[1])).toContain(SECRET);
    expect(out.messages[1]).toEqual(request.messages[1]);
    expect(count).toBe(4);
    expect(JSON.stringify(request)).toContain(SECRET);
    // Tool definitions carry names and descriptions the model sees — and the
    // tools list itself is not a message, so it passes through as-is.
    expect(out.tools).toBe(request.tools);
  });

  it("masks the organization names it is given per call", async () => {
    const { request: out } = scrubRequest(
      { ...request, messages: [{ role: "user", content: "deploy to gitlab.corp.internal" }] },
      ["corp.internal"],
    );
    expect(JSON.stringify(out.messages)).not.toContain("corp.internal");
  });
});

describe("guardModel", () => {
  it("scrubs the request, forwards it and reports how many spans it hid", async () => {
    const seen: ModelRequest[] = [];
    const reported: number[] = [];
    const guarded = guardModel(saying("ok", seen), {
      internalDomains: () => ["corp.internal"],
      onRedaction: (n) => reported.push(n),
    });
    const collected = [];
    for await (const event of guarded.stream(request, signal)) collected.push(event);
    expect(JSON.stringify(seen[0]?.system)).not.toContain(SECRET);
    expect(reported).toEqual([4]);
    expect(collected.map((e) => e.type)).toEqual(["text_delta", "finish"]);
    // Name and vision pass through so callers cannot tell the wrapper apart.
    expect(guarded.name).toBe("fake");
    expect(guarded.vision).toBe(true);
  });

  it("says nothing when the request is already clean", async () => {
    const reported: number[] = [];
    const guarded = guardModel(saying("ok"), { onRedaction: (n) => reported.push(n) });
    for await (const event of guarded.stream(
      { ...request, system: "You help.", messages: [{ role: "user", content: "hello" }] },
      signal,
    )) {
      void event;
    }
    expect(reported).toEqual([]);
  });
});

describe("spansForNotice", () => {
  const span = (original: string) => ({
    kind: "address" as const,
    rule: "net:private-ip",
    original,
  });

  it("lists a value masked in several messages once", () => {
    const { spans } = scrubRequest(request);
    expect(spans).toHaveLength(4);
    const told = spansForNotice(spans);
    expect(told.spans.map((item) => item.text).sort()).toEqual(["me@corp.cn", SECRET].sort());
    expect(told.more).toBe(0);
  });

  it("counts the distinct values its cap leaves out, not the repeats", () => {
    const told = spansForNotice([span("a"), span("a"), span("b"), span("c"), span("c")], 2);
    expect(told.spans.map((item) => item.text)).toEqual(["a", "b"]);
    expect(told.more).toBe(1);
  });
});

describe("withDemask", () => {
  const calls: { name: string; arguments: unknown }[] = [];
  const gateway: ToolGateway = {
    list: () => Promise.resolve([]),
    invoke(call) {
      calls.push({ name: call.name, arguments: call.arguments });
      return Promise.resolve({ isError: false, content: "done" });
    },
  };

  it("restores placeholders in file-tool arguments and nowhere else", async () => {
    const redactor = new Redactor({ restore: true });
    const masked = redactor.mask(`secret is ${SECRET}`).text;
    const token = masked.replace("secret is ", "");
    const wrapped = withDemask(gateway, redactor);
    await wrapped.invoke(
      {
        id: "1",
        name: "file_edit",
        arguments: { path: "a.ts", search: `before ${token} after` },
      },
      signal,
    );
    await wrapped.invoke(
      {
        id: "2",
        name: "shell_run",
        arguments: { command: `echo ${token}` },
      },
      signal,
    );
    expect(calls[0]?.arguments).toEqual({ path: "a.ts", search: `before ${SECRET} after` });
    expect(calls[1]?.arguments).toEqual({ command: `echo ${token}` });
  });

  it("passes every call through untouched when masking is irreversible", async () => {
    const redactor = new Redactor({ restore: false });
    expect(withDemask(gateway, redactor)).toBe(gateway);
    expect(withDemask(gateway, undefined)).toBe(gateway);
  });
});
