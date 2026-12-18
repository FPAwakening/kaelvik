import { describe, expect, it } from "vitest";
import { configFromEnv } from "./config.js";

const base = { KAELVIK_SERVER_ADMIN_TOKEN: "admin-token-for-tests-0123456789" };
const dingtalk = {
  KAELVIK_DINGTALK_CLIENT_ID: "client",
  KAELVIK_DINGTALK_CLIENT_SECRET: "secret",
  KAELVIK_DINGTALK_CARD_TEMPLATE_ID: "template",
  KAELVIK_DINGTALK_CARD_CALLBACK_URL: "https://control.example/v1/im/dingtalk/card-callback",
  KAELVIK_DINGTALK_CARD_SECRET: "card-secret",
};

describe("dingtalk configuration", () => {
  it("accepts pre-rename CIRQUA_* environment variables when KAELVIK_* is absent", () => {
    const config = configFromEnv({
      CIRQUA_SERVER_ADMIN_TOKEN: base.KAELVIK_SERVER_ADMIN_TOKEN,
      CIRQUA_SERVER_DATA: "legacy-data",
    });
    expect(config.adminToken).toBe(base.KAELVIK_SERVER_ADMIN_TOKEN);
    expect(config.dataDir).toBe("legacy-data");
    const renamed = configFromEnv({
      ...base,
      CIRQUA_SERVER_DATA: "legacy-data",
      KAELVIK_SERVER_DATA: "new-data",
    });
    expect(renamed.dataDir).toBe("new-data");
  });

  it("stays disabled when the example file's empty values are copied unchanged", () => {
    expect(
      configFromEnv({
        ...base,
        KAELVIK_DINGTALK_CLIENT_ID: "",
        KAELVIK_DINGTALK_CLIENT_SECRET: "",
        KAELVIK_DINGTALK_CARD_TEMPLATE_ID: "",
        KAELVIK_DINGTALK_CARD_CALLBACK_URL: "",
        KAELVIK_DINGTALK_CARD_SECRET: "",
      }).dingtalk,
    ).toBeUndefined();
  });

  it("derives distinct default route keys for distinct callback urls", () => {
    const one = configFromEnv({ ...base, ...dingtalk }).dingtalk?.cardRouteKey;
    const two = configFromEnv({
      ...base,
      ...dingtalk,
      KAELVIK_DINGTALK_CARD_CALLBACK_URL: "https://other.example/v1/im/dingtalk/card-callback",
    }).dingtalk?.cardRouteKey;
    expect(one).toMatch(/^kaelvik-approval-[0-9a-f]{12}$/);
    expect(two).toMatch(/^kaelvik-approval-[0-9a-f]{12}$/);
    expect(one).not.toBe(two);
  });

  it("honors an explicit route key", () => {
    expect(
      configFromEnv({ ...base, ...dingtalk, KAELVIK_DINGTALK_CARD_ROUTE_KEY: "route-x" }).dingtalk
        ?.cardRouteKey,
    ).toBe("route-x");
  });
});
