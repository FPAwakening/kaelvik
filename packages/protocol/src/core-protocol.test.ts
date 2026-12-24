import { describe, expect, it } from "vitest";
import schema from "../schema/core-protocol.v1.json" with { type: "json" };

describe("core protocol schema", () => {
  it("freezes the stable core error classification", () => {
    expect(schema.$defs.CoreErrorCode.enum).toEqual([
      "invalid_args",
      "unknown_method",
      "not_found",
      "locked",
      "unavailable",
      "invalid_rules",
      "policy_rejected",
      "network_unavailable",
      "submission_blocked",
      "storage",
      "io",
      "execution",
    ]);
    expect(schema.$defs.CoreRpcErrorData.required).toEqual(["coreError"]);
  });

  it("freezes the method catalogue without duplicates", () => {
    const methods = schema.$defs.CoreMethod.enum ?? [];
    expect(methods).toHaveLength(51);
    expect(methods).toContain("memory.veto");
    expect(new Set(methods)).toHaveLength(methods.length);
    expect(methods).toEqual([...methods].sort());
    expect(methods).toEqual(expect.arrayContaining(["mcp.start", "mcp.write", "mcp.stop"]));
    for (const method of methods) {
      expect(method).toMatch(/^[a-z]+\.[a-z_]+$/);
    }
  });

  it("freezes the three tool-call result branches", () => {
    expect(schema.$defs.CoreToolReply.oneOf?.map((item) => item.$ref)).toEqual([
      "#/$defs/CoreToolCompleted",
      "#/$defs/CoreToolApprovalRequired",
      "#/$defs/CoreToolCredentialRequired",
    ]);
    expect(schema.$defs.CoreToolCompleted.required).toEqual(["status", "content", "isError"]);
    expect(schema.$defs.CoreToolApprovalRequired.required).toEqual([
      "status",
      "ticket",
      "tool",
      "target",
      "reason",
      "confined",
      "network",
    ]);
    expect(schema.$defs.CoreToolCredentialRequired.required).toEqual([
      "status",
      "ticket",
      "repo",
      "branch",
    ]);
    expect(schema.$defs.CoreToolCompleted.properties.review.$ref).toBe("#/$defs/CoreToolReview");
    expect(schema.$defs.CoreToolCompleted.properties.changed.items.$ref).toBe(
      "#/$defs/CoreToolFileChange",
    );
    expect(schema.$defs.CoreToolFileChangeKind.enum).toEqual(["added", "modified", "deleted"]);
    expect(schema.$defs.CoreToolCompleted.properties.images.items.$ref).toBe(
      "#/$defs/CoreToolImage",
    );
    expect(schema.$defs.CoreToolImage.required).toEqual(["mediaType", "data"]);
  });
});
