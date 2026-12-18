import { describe, expect, it } from "vitest";
import {
  dingtalkCardSignature,
  dingtalkRobotSignature,
  freshDingTalkTimestamp,
  verifyDingTalkSignature,
} from "./dingtalk-signing.js";

describe("dingtalk signing", () => {
  it("computes the card callback signature documented by DingTalk", () => {
    expect(dingtalkCardSignature("secret", "1700000000000")).toBe(
      "T+LOEv1r7F4GSLI7+/8Vi6X8GLOiFLTCBzFGcUSKleE=",
    );
  });

  it("computes the robot message signature documented by DingTalk", () => {
    expect(dingtalkRobotSignature("secret", "1700000000000")).toBe(
      "OuzzJR5+xZ4/EYwqtNt6sMYZQMTa/HEGvc9miJe7XzY=",
    );
  });

  it("accepts only the exact signature", () => {
    const expected = dingtalkCardSignature("secret", "1700000000000");
    expect(verifyDingTalkSignature(expected, expected)).toBe(true);
    expect(verifyDingTalkSignature("forged", expected)).toBe(false);
    expect(verifyDingTalkSignature(undefined, expected)).toBe(false);
  });

  it("bounds timestamp skew", () => {
    const now = 1_700_000_000_000;
    expect(freshDingTalkTimestamp(String(now), now)).toBe(true);
    expect(freshDingTalkTimestamp(String(now - 3_599_000), now)).toBe(true);
    expect(freshDingTalkTimestamp(String(now - 3_601_000), now)).toBe(false);
    expect(freshDingTalkTimestamp(String(now + 3_601_000), now)).toBe(false);
    expect(freshDingTalkTimestamp("not-a-number", now)).toBe(false);
  });
});
