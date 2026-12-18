import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReplayUpload } from "@kaelvik/protocol";
import { describe, expect, it } from "vitest";
import type { CoreGateway, StoredFrame, StoredTail } from "./core-gateway.js";
import { frame, messagesFromReplay, Refused, ReplayUploader } from "./replay-upload.js";

const message = (content: string, role = "user") => ({ role, content });

function setup(streams: Record<string, StoredFrame[]>) {
  const dir = mkdtempSync(join(tmpdir(), "kaelvik-replay-"));
  const received: ReplayUpload[] = [];
  let failure: Error | undefined;
  const core = {
    listSessions: async () =>
      Object.keys(streams).map((id) => ({
        id,
        title: "t",
        updatedAt: Date.now() + 60_000,
        count: 1,
      })),
    tailSession: async (id: string, from: number, limit: number) => {
      const stream = streams[id] ?? [];
      const frames = stream.filter((record) => record.seq >= from).slice(0, limit);
      const next = frames.length === 0 ? from : (frames[frames.length - 1]?.seq ?? 0) + 1;
      return { frames, next, more: next < stream.length } as StoredTail;
    },
    policy: async () => ({ repository: "acme/app" }),
  } as unknown as CoreGateway;
  const uploader = new ReplayUploader(
    () => core,
    join(dir, "state.json"),
    async (upload) => {
      if (failure !== undefined) throw failure;
      received.push(upload);
    },
  );
  return {
    received,
    uploader,
    fail: (error: Error | undefined) => {
      failure = error;
    },
  };
}

const records = (id: number, bodies: unknown[]): StoredFrame[] =>
  bodies.map((body, index) => ({ seq: index + id, kind: "message", body }));

describe("frame", () => {
  it("maps each record kind and bounds bodies", () => {
    expect(frame({ seq: 0, kind: "meta", body: { workspace: "/w", title: "Hello" } })).toEqual({
      seq: 0,
      kind: "system_note",
      body: { note: "began", title: "Hello" },
    });
    expect(frame({ seq: 1, kind: "truncate", body: { length: 3 } })).toEqual({
      seq: 1,
      kind: "system_note",
      body: { note: "rewound", length: 3 },
    });
    // Checkpoints are host-internal state: they cross as contentless placeholders
    // so the server sees a contiguous stream and a real gap stays an alarm.
    expect(frame({ seq: 2, kind: "checkpoint", body: {} })).toEqual({
      seq: 2,
      kind: "system_note",
      body: { note: "internal" },
    });

    const user = frame({ seq: 3, kind: "message", body: message("hi") });
    expect(user).toEqual({
      seq: 3,
      kind: "user",
      body: { text: "hi", truncated: false, images: 0 },
    });

    const huge = "x".repeat(20 * 1024);
    const bounded = frame({ seq: 4, kind: "message", body: message(huge) });
    expect((bounded?.body as { truncated: boolean } | undefined)?.truncated).toBe(true);
    expect((bounded?.body as { text: string } | undefined)?.text.length).toBe(16 * 1024);

    const assistant = frame({
      seq: 5,
      kind: "message",
      body: {
        role: "assistant",
        content: [
          { type: "text", text: "looking" },
          { type: "tool_call", id: "c1", name: "shell_run", arguments: '{"command":"ls"}' },
        ],
      },
    });
    expect(assistant?.kind).toBe("assistant");
    const parts =
      (assistant?.body as { parts: Record<string, unknown>[] } | undefined)?.parts ?? [];
    expect(parts[1]?.name).toBe("shell_run");

    const tool = frame({
      seq: 6,
      kind: "message",
      body: {
        role: "tool",
        toolName: "shell_run",
        toolCallId: "c1",
        content: "out",
        isError: false,
      },
    });
    expect(tool).toEqual({
      seq: 6,
      kind: "tool_result",
      body: {
        toolName: "shell_run",
        toolCallId: "c1",
        isError: false,
        images: 0,
        text: "out",
        truncated: false,
      },
    });
  });

  it("never lets one frame body outgrow what the server would accept", () => {
    // The server refuses a batch when any frame body is 64 KB canonical or
    // more, and a refused batch is dead. An assistant turn of many parts
    // could still overflow even when every part is inside its own cap, so
    // the frame itself carries a hard budget and degrades gracefully.
    const many = Array.from({ length: 40 }, (_, index) => ({
      type: "text",
      text: `part ${index}: ${"y".repeat(15 * 1024)}`,
    }));
    const assistant = frame({
      seq: 0,
      kind: "message",
      body: { role: "assistant", content: many },
    });
    const canonical = Buffer.byteLength(JSON.stringify(assistant?.body), "utf8");
    expect(canonical).toBeLessThan(64 * 1024);
    const parts =
      (assistant?.body as { parts: { type: string; text?: string }[] } | undefined)?.parts ?? [];
    expect(parts.some((part) => part.type === "text" && !part.text?.includes("omitted"))).toBe(
      true,
    );
    // What does not fit whole is dropped, and the omission is on the record.
    expect(parts.at(-1)?.text).toMatch(/omitted/);
    expect(parts.length).toBeLessThan(many.length + 1);
  });

  it("bounds reasoning text but never uploads provider signatures or encrypted state", () => {
    const assistant = frame({
      seq: 0,
      kind: "message",
      body: {
        role: "assistant",
        content: [
          {
            type: "thinking",
            text: "visible reasoning",
            source: "anthropic",
            wire: {
              type: "thinking",
              thinking: "visible reasoning",
              signature: "secret-signature",
            },
          },
          {
            type: "thinking",
            text: "",
            source: "anthropic",
            wire: { type: "redacted_thinking", data: "secret-redacted" },
          },
        ],
      },
    });
    expect(assistant?.body).toEqual({
      parts: [
        { type: "thinking", text: "visible reasoning", truncated: false },
        { type: "thinking", text: "", truncated: false },
      ],
    });
    expect(JSON.stringify(assistant)).not.toContain("secret-signature");
    expect(JSON.stringify(assistant)).not.toContain("secret-redacted");
  });

  it("never uploads Responses output-item wire kept for stateless replay", () => {
    const assistant = frame({
      seq: 0,
      kind: "message",
      body: {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "visible answer",
            source: "openai-responses",
            wire: { id: "msg_secret", type: "message", phase: "final_answer" },
          },
          {
            type: "tool_call",
            id: "call_1",
            name: "shell_run",
            arguments: { command: "dir" },
            source: "openai-responses",
            wire: { id: "fc_secret", type: "function_call", arguments: '{"command":"dir"}' },
          },
        ],
      },
    });
    expect(assistant?.body).toEqual({
      parts: [
        { type: "text", text: "visible answer", truncated: false },
        {
          type: "tool_call",
          id: "call_1",
          name: "shell_run",
          text: '{"command":"dir"}',
          truncated: false,
        },
      ],
    });
    expect(JSON.stringify(assistant)).not.toContain("msg_secret");
    expect(JSON.stringify(assistant)).not.toContain("fc_secret");
  });

  it("does not carry image data, only that images were there", () => {
    const withImage = frame({
      seq: 0,
      kind: "message",
      body: { role: "user", content: "look", images: [{ mediaType: "image/png", data: "raw" }] },
    });
    expect(withImage?.body).toEqual({ text: "look", truncated: false, images: 1 });
    expect(JSON.stringify(withImage)).not.toContain("raw");

    const toolImage = frame({
      seq: 1,
      kind: "message",
      body: {
        role: "tool",
        toolName: "browser_screenshot",
        content: "captured",
        images: [{ mediaType: "image/jpeg", data: "raw" }],
        isError: false,
      },
    });
    expect(toolImage?.body).toMatchObject({ images: 1, text: "captured" });
    expect(JSON.stringify(toolImage)).not.toContain("raw");
  });
});

describe("messagesFromReplay", () => {
  it("rebuilds user, assistant and tool messages in model shape", () => {
    const frames = [
      { seq: 0, kind: "user", body: { text: "fix it", truncated: false, images: 0 } },
      {
        seq: 1,
        kind: "assistant",
        body: {
          parts: [
            { type: "text", text: "I will look", truncated: false },
            {
              type: "tool_call",
              id: "call-1",
              name: "file_read",
              text: '{"path":"a.ts"}',
              truncated: false,
            },
          ],
        },
      },
      {
        seq: 2,
        kind: "tool_result",
        body: {
          toolName: "file_read",
          toolCallId: "call-1",
          isError: false,
          images: 0,
          text: "content",
          truncated: false,
        },
      },
    ];
    expect(messagesFromReplay(frames)).toEqual([
      { role: "user", content: "fix it" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "I will look" },
          { type: "tool_call", id: "call-1", name: "file_read", arguments: { path: "a.ts" } },
        ],
        stopReason: "tool_calls",
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
      },
      {
        role: "tool",
        toolCallId: "call-1",
        toolName: "file_read",
        content: "content",
        isError: false,
      },
    ]);
  });

  it("honors rewind records and skips answers to calls that are not open", () => {
    const assistant = (text: string) => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text }],
      stopReason: "end" as const,
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    });
    const frames = [
      { seq: 0, kind: "user", body: { text: "first" } },
      { seq: 1, kind: "assistant", body: { parts: [{ type: "text", text: "answer" }] } },
      { seq: 2, kind: "user", body: { text: "abandoned" } },
      { seq: 3, kind: "assistant", body: { parts: [{ type: "text", text: "abandoned answer" }] } },
      { seq: 4, kind: "system_note", body: { note: "rewound", length: 2 } },
      { seq: 5, kind: "user", body: { text: "instead" } },
      { seq: 6, kind: "tool_result", body: { toolCallId: "missing", text: "orphan" } },
    ];
    expect(messagesFromReplay(frames)).toEqual([
      { role: "user", content: "first" },
      assistant("answer"),
      { role: "user", content: "instead" },
    ]);
  });

  it("counts skipped messages when applying a rewind length", () => {
    const frames = [
      { seq: 0, kind: "user", body: { text: "first" } },
      { seq: 1, kind: "assistant", body: { parts: [{ type: "thinking", text: "hidden" }] } },
      { seq: 2, kind: "user", body: { text: "abandoned" } },
      { seq: 3, kind: "system_note", body: { note: "rewound", length: 2 } },
      { seq: 4, kind: "user", body: { text: "instead" } },
    ];
    expect(messagesFromReplay(frames)).toEqual([
      { role: "user", content: "first" },
      { role: "user", content: "instead" },
    ]);
  });

  it("pairs older streams without result ids in call order, and skips what cannot be reconstructed", () => {
    const frames = [
      {
        seq: 0,
        kind: "assistant",
        body: {
          parts: [
            { type: "tool_call", id: "a", name: "one", text: "{}" },
            { type: "tool_call", id: "b", name: "two", text: "not json" },
          ],
        },
      },
      { seq: 1, kind: "system_note", body: { note: "internal" } },
      { seq: 2, kind: "tool_result", body: { toolName: "one", text: "first" } },
      { seq: 3, kind: "tool_result", body: { toolName: "two", text: "second", isError: true } },
    ];
    const messages = messagesFromReplay(frames);
    expect(messages).toHaveLength(3);
    expect(messages[1]).toMatchObject({ role: "tool", toolCallId: "a", content: "first" });
    expect(messages[2]).toMatchObject({ role: "tool", toolCallId: "b", content: "second" });
    const assistant = messages[0];
    if (assistant?.role !== "assistant") throw new Error("assistant missing");
    const second = assistant.content[1];
    if (second?.type !== "tool_call") throw new Error("tool call missing");
    expect(second.invalidArguments).toBe("not json");
  });
});

describe("ReplayUploader", () => {
  it("sends each frame once, in order, resuming after failures", async () => {
    const streams = {
      "aaaaaaaa-0000-0000-0000-000000000000": records(0, [message("one"), message("two")]),
    };
    const t = setup(streams);
    expect(await t.uploader.flush()).toBe(2);
    expect(await t.uploader.flush()).toBe(0);
    streams["aaaaaaaa-0000-0000-0000-000000000000"] = records(0, [
      message("one"),
      message("two"),
      message("three"),
    ]);
    expect(await t.uploader.flush()).toBe(1);
    const bodies = t.received.flatMap((upload) =>
      upload.frames.map((item) => (item.body as { text: string }).text),
    );
    expect(bodies).toEqual(["one", "two", "three"]);
    expect(t.received.every((upload) => upload.conversation.startsWith("aaaaaaaa"))).toBe(true);
    // Every batch carries the workspace's repository: it routes who may watch (ADR 0027).
    expect(t.received.every((upload) => upload.project === "acme/app")).toBe(true);
  });

  it("a failed pass is retried from the saved cursor, never skipping", async () => {
    const streams = {
      "aaaaaaaa-0000-0000-0000-000000000000": records(0, [message("one"), message("two")]),
    };
    const t = setup(streams);
    t.fail(new Error("network down"));
    expect(await t.uploader.flush()).toBe(0);
    t.fail(undefined);
    expect(await t.uploader.flush()).toBe(2);
    expect(t.received[0]?.frames.map((item) => item.seq)).toEqual([0, 1]);
  });

  it("frames the server refuses are loud, and the broken stream leaves the passes", async () => {
    const streams = {
      "aaaaaaaa-0000-0000-0000-000000000000": records(0, [message("one")]),
    };
    const t = setup(streams);
    t.fail(new Refused("will never take these"));
    // A refusal is data loss on the control plane, not a retryable hiccup: the
    // pass rejects so the host surfaces it, instead of skipping in silence.
    await expect(t.uploader.flush()).rejects.toThrow(/refused frames permanently/);
    expect(t.received).toEqual([]);
    // The stream can never be contiguous on the server again, so the
    // conversation leaves every later pass instead of refusing forever.
    expect(await t.uploader.flush()).toBe(0);
    // Even frames arriving later are not offered: the gap is already permanent.
    streams["aaaaaaaa-0000-0000-0000-000000000000"] = records(0, [message("one"), message("two")]);
    expect(await t.uploader.flush()).toBe(0);
    expect(t.received).toEqual([]);
  });

  it("a refusal in one conversation does not stop the others", async () => {
    const streams: Record<string, StoredFrame[]> = {
      "aaaaaaaa-0000-0000-0000-000000000000": records(0, [message("a1")]),
      "bbbbbbbb-0000-0000-0000-000000000000": records(0, [message("b1")]),
    };
    const dir = mkdtempSync(join(tmpdir(), "kaelvik-replay-"));
    const received: ReplayUpload[] = [];
    const core = {
      listSessions: async () =>
        Object.keys(streams).map((id) => ({
          id,
          title: "t",
          updatedAt: Date.now() + 60_000,
          count: 1,
        })),
      tailSession: async (id: string, from: number, limit: number) => {
        const stream = streams[id] ?? [];
        const frames = stream.filter((record) => record.seq >= from).slice(0, limit);
        const next = frames.length === 0 ? from : (frames[frames.length - 1]?.seq ?? 0) + 1;
        return { frames, next, more: next < stream.length } as StoredTail;
      },
      policy: async () => ({ repository: "acme/app" }),
    } as unknown as CoreGateway;
    const uploader = new ReplayUploader(
      () => core,
      join(dir, "state.json"),
      async (upload) => {
        if (upload.conversation === "aaaaaaaa-0000-0000-0000-000000000000") {
          throw new Refused("will never take these");
        }
        received.push(upload);
      },
    );
    await expect(uploader.flush()).rejects.toThrow(/refused/);
    expect(received.map((upload) => upload.conversation)).toEqual([
      "bbbbbbbb-0000-0000-0000-000000000000",
    ]);
    // The healthy conversation keeps uploading on later passes.
    streams["bbbbbbbb-0000-0000-0000-000000000000"] = records(0, [message("b1"), message("b2")]);
    expect(await uploader.flush()).toBe(1);
  });

  it("follows more than one conversation, each with its own cursor", async () => {
    const streams = {
      "aaaaaaaa-0000-0000-0000-000000000000": records(0, [message("a1")]),
      "bbbbbbbb-0000-0000-0000-000000000000": records(0, [message("b1"), message("b2")]),
    };
    const t = setup(streams);
    expect(await t.uploader.flush()).toBe(3);
    const byConversation = new Map(
      t.received.map((upload) => [upload.conversation, upload.frames.length]),
    );
    expect(byConversation.get("aaaaaaaa-0000-0000-0000-000000000000")).toBe(1);
    expect(byConversation.get("bbbbbbbb-0000-0000-0000-000000000000")).toBe(2);
  });

  it("drain starts a pass after one already in flight", async () => {
    const id = "aaaaaaaa-0000-0000-0000-000000000000";
    const streams = { [id]: records(0, [message("one")]) };
    const dir = mkdtempSync(join(tmpdir(), "kaelvik-replay-"));
    const received: ReplayUpload[] = [];
    let release = () => {};
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let held = true;
    let firstTail = true;
    let tailSeen = () => {};
    const sawTail = new Promise<void>((done) => {
      tailSeen = done;
    });
    const core = {
      listSessions: async () => [{ id, title: "t", updatedAt: Date.now() + 60_000, count: 1 }],
      tailSession: async (_id: string, from: number, limit: number) => {
        const stream = streams[id] ?? [];
        if (firstTail) {
          firstTail = false;
          tailSeen();
        }
        const frames = stream.filter((record) => record.seq >= from).slice(0, limit);
        const next = frames.length === 0 ? from : (frames[frames.length - 1]?.seq ?? 0) + 1;
        return { frames, next, more: next < stream.length } as StoredTail;
      },
      policy: async () => ({ repository: "acme/app" }),
    } as unknown as CoreGateway;
    const uploader = new ReplayUploader(
      () => core,
      join(dir, "state.json"),
      async (upload) => {
        if (held) {
          held = false;
          await gate;
        }
        received.push(upload);
      },
    );

    const first = uploader.flush();
    await sawTail;
    streams[id] = records(0, [message("one"), message("two")]);
    const draining = uploader.drain();
    release();
    expect(await first).toBe(1);
    expect(await draining).toBe(1);
    expect(
      received.flatMap((upload) =>
        upload.frames.map((item) => (item.body as { text: string }).text),
      ),
    ).toEqual(["one", "two"]);
  });

  it("never uploads a conversation untouched since recording began", async () => {
    // Recording switches on at T; the personal conversation from before it
    // stays local, the one started under the regime uploads.
    const began = 1_800_000_000_000;
    const old = "aaaaaaaa-0000-0000-0000-000000000000";
    const fresh = "bbbbbbbb-0000-0000-0000-000000000000";
    const streams = {
      [old]: records(0, [message("personal, before the organization")]),
      [fresh]: records(0, [message("organizational work")]),
    };
    const dir = mkdtempSync(join(tmpdir(), "kaelvik-replay-"));
    const received: ReplayUpload[] = [];
    const core = {
      listSessions: async () => [
        { id: old, title: "old", updatedAt: began - 60_000, count: 1 },
        { id: fresh, title: "fresh", updatedAt: began + 60_000, count: 1 },
      ],
      tailSession: async (id: string, from: number, limit: number) => {
        const stream = streams[id as keyof typeof streams] ?? [];
        const frames = stream.filter((record) => record.seq >= from).slice(0, limit);
        const next = frames.length === 0 ? from : (frames[frames.length - 1]?.seq ?? 0) + 1;
        return { frames, next, more: next < stream.length } as StoredTail;
      },
      policy: async () => ({ repository: "acme/app" }),
    } as unknown as CoreGateway;
    const uploader = new ReplayUploader(
      () => core,
      join(dir, "state.json"),
      async (upload) => {
        received.push(upload);
      },
      () => began,
    );
    await uploader.drain();
    expect(received.map((upload) => upload.conversation)).toEqual([fresh]);
  });
});
