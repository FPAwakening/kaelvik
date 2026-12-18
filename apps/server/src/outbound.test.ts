import { describe, expect, it } from "vitest";
import { scrubChatBody, scrubEmbeddingInput } from "./outbound.js";

const SECRET = `sk-${"x9Y8".repeat(9)}`;

describe("scrubChatBody", () => {
  it("masks texts in every message shape and leaves the structure alone", () => {
    const body = {
      model: "m",
      stream: true,
      messages: [
        { role: "system", content: `key is ${SECRET}` },
        { role: "user", content: `deploy to 10.1.2.3 on gitlab.corp.internal` },
        {
          role: "user",
          content: [
            { type: "text", text: `mail me@corp.cn` },
            { type: "image_url", image_url: { url: "data:image/png;base64,xx" } },
          ],
        },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "c1",
              function: { name: "file_read", arguments: `{"path":".env","key":"${SECRET}"}` },
            },
          ],
        },
        { role: "tool", tool_call_id: "c1", content: `export KEY=${SECRET}` },
      ],
    };
    const { body: out, count } = scrubChatBody(body, ["corp.internal"]);
    const text = JSON.stringify(out);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("10.1.2.3");
    expect(text).not.toContain("corp.internal");
    expect(text).not.toContain("me@corp.cn");
    // 1 secret in system + address & domain in user + mail in part + secret in
    // arguments + secret in tool result.
    expect(count).toBe(6);
    // The fields a relayed request needs survive untouched.
    expect(out.model).toBe("m");
    expect(out.stream).toBe(true);
    const image = (out.messages as Record<string, unknown>[])[2] as {
      content: Record<string, unknown>[];
    };
    expect(image.content[1]).toEqual({
      type: "image_url",
      image_url: { url: "data:image/png;base64,xx" },
    });
    // And the caller's body is not mutated.
    expect(JSON.stringify(body)).toContain(SECRET);
  });

  it("passes an unknown-shaped body through", () => {
    const body = { messages: "not-an-array", extra: 1 };
    const { body: out, count } = scrubChatBody(body, []);
    expect(out.messages).toBe("not-an-array");
    expect(out.extra).toBe(1);
    expect(count).toBe(0);
  });
});

describe("scrubEmbeddingInput", () => {
  it("masks each text before it is vectorized", () => {
    const { input, count } = scrubEmbeddingInput([`const k = "${SECRET}"`, "plain code"], []);
    expect(input[0]).not.toContain(SECRET);
    expect(input[1]).toBe("plain code");
    expect(count).toBe(1);
  });
});
