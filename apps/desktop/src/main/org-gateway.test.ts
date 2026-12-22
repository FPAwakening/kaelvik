import { afterEach, describe, expect, it, vi } from "vitest";
import { createOrgGateway, type OrgGatewayHost } from "./org-gateway.js";

function host(): OrgGatewayHost {
  return {
    account: { token: "tok" } as OrgGatewayHost["account"],
    settings: {
      profile: () => ({ baseUrl: "https://own.example", model: "own", apiKey: "k" }),
      backups: () => [],
      assigned: () => undefined,
    } as unknown as OrgGatewayHost["settings"],
    policySync: { configured: true } as OrgGatewayHost["policySync"],
    policy: () => ({}) as ReturnType<OrgGatewayHost["policy"]>,
    cores: () => [],
    emit: () => undefined,
  };
}

const answer = (restricted: boolean) =>
  new Response(
    JSON.stringify({
      enabled: true,
      model: "org-model",
      contextTokens: 128_000,
      models: [],
      ...(restricted ? { restricted: true } : {}),
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

describe("refreshGateway", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.KAELVIK_SERVER_URL;
  });

  it("scopes an explicit meeting choice and its output budget to one gateway client", async () => {
    process.env.KAELVIK_SERVER_URL = "https://cp.example";
    const gateway = createOrgGateway(host());
    const rates = { inputPrice: 1, outputPrice: 2, contextTokens: 32000 };
    gateway.state.orgModel = {
      model: "default",
      contextTokens: 128000,
      models: [
        { id: "default", name: "Main", ...rates },
        { id: "secondary", name: "Review", ...rates },
      ],
    };
    const requests: { model: string; max_tokens?: number }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)));
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    });
    expect(gateway.model(undefined, "private")).toBeUndefined();
    for (const model of [gateway.model(undefined, "secondary", 640), gateway.model()]) {
      if (!model) throw new Error("Expected a gateway client");
      const response = [];
      for await (const event of model.stream(
        { system: "", messages: [], tools: [] },
        new AbortController().signal,
      ))
        response.push(event.type);
      expect(response.at(-1)).toBe("finish");
    }
    expect(requests[0]).toMatchObject({ model: "secondary", max_tokens: 640 });
    expect(requests[1]?.model).toBe("default");
    expect(requests[1]?.max_tokens).toBeUndefined();
    gateway.state.orgModel = undefined;
    gateway.state.orgRestricted = true;
    expect(gateway.model(undefined, "secondary")).toBeUndefined();
  });

  it("keeps the last answer through a network failure instead of falling open", async () => {
    process.env.KAELVIK_SERVER_URL = "https://cp.example";
    const gateway = createOrgGateway(host());
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(true)),
    );
    await gateway.refreshGateway();
    expect(gateway.state.orgRestricted).toBe(true);
    expect(gateway.state.orgModel?.model).toBe("org-model");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    await gateway.refreshGateway();
    expect(gateway.state.orgRestricted).toBe(true);
    expect(gateway.state.orgModel?.model).toBe("org-model");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("broken", { status: 502 })),
    );
    await gateway.refreshGateway();
    expect(gateway.state.orgRestricted).toBe(true);
    expect(gateway.state.orgModel?.model).toBe("org-model");
  });

  it("applies a definitive answer that lifts the restriction", async () => {
    process.env.KAELVIK_SERVER_URL = "https://cp.example";
    const gateway = createOrgGateway(host());
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(true)),
    );
    await gateway.refreshGateway();
    expect(gateway.state.orgRestricted).toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(false)),
    );
    await gateway.refreshGateway();
    expect(gateway.state.orgRestricted).toBe(false);
  });

  it("clears the gateway when signed out", async () => {
    process.env.KAELVIK_SERVER_URL = "https://cp.example";
    const mine = host();
    const gateway = createOrgGateway(mine);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer(true)),
    );
    await gateway.refreshGateway();
    expect(gateway.state.orgModel?.model).toBe("org-model");

    (mine.account as { token: string | undefined }).token = undefined;
    await gateway.refreshGateway();
    expect(gateway.state.orgModel).toBeUndefined();
    expect(gateway.state.orgRestricted).toBe(false);
  });
});
