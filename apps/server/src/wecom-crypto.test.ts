import { describe, expect, it } from "vitest";
import { WeComCrypto, xmlField } from "./wecom-crypto.js";

// The 43-character key from the official documentation examples.
const KEY = "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
const crypto = new WeComCrypto("token-x", KEY, "corp-id");

describe("wecom callback crypto", () => {
  it("round-trips a message through encrypt and decrypt", () => {
    const message = "<xml><MsgType><![CDATA[event]]></MsgType></xml>";
    expect(crypto.decrypt(crypto.encrypt(message))).toBe(message);
  });

  it("produces the documented signature shape", () => {
    const signature = crypto.signature("1409304148", "14030194", "encrypted-body");
    expect(signature).toMatch(/^[0-9a-f]{40}$/);
    expect(crypto.verify("1409304148", "14030194", "encrypted-body", signature)).toBe(true);
    expect(crypto.verify("1409304148", "14030194", "encrypted-body", "wrong")).toBe(false);
  });

  it("refuses a body sealed for another receive id", () => {
    const other = new WeComCrypto("token-x", KEY, "another-corp");
    const sealed = crypto.encrypt("hello");
    expect(() => other.decrypt(sealed)).toThrow();
  });

  it("reads flat xml fields with or without CDATA", () => {
    const xml =
      "<xml><Event><![CDATA[template_card_event]]></Event><EventKey><![CDATA[approve:abc]]></EventKey><AgentID>7</AgentID></xml>";
    expect(xmlField(xml, "Event")).toBe("template_card_event");
    expect(xmlField(xml, "EventKey")).toBe("approve:abc");
    expect(xmlField(xml, "AgentID")).toBe("7");
    expect(xmlField(xml, "Missing")).toBeUndefined();
  });
});
