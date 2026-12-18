import { describe, expect, it } from "vitest";
import {
  OFFICIAL_KEYS,
  OFFICIAL_SOURCE,
  resolveSources,
  sourcesFromEnvironment,
} from "./sources.js";

const mine = { id: "team", name: "团队市场", url: "https://team.example/index.json" };
const key = "ab".repeat(32);

describe("market sources", () => {
  it("starts with the built-in market and adds the person's own", () => {
    const rules = resolveSources({ personal: [mine] });
    expect(rules.managed).toBe(false);
    expect(rules.disabled).toBe(false);
    expect(rules.sources.map((source) => [source.id, source.origin])).toEqual([
      ["official", "built-in"],
      ["team", "personal"],
    ]);
    expect(rules.sources[0]?.url).toBe(OFFICIAL_SOURCE.url);
    expect(rules.sources[0]?.trusted).toEqual(OFFICIAL_KEYS);
  });

  it("lets a deployment replace the built-in market", () => {
    const environment = sourcesFromEnvironment(
      JSON.stringify([
        { id: "mirror", name: "镜像", url: "file:///srv/market/index.json", keys: { corp: key } },
        { id: "bad" },
      ]),
    );
    expect(environment).toHaveLength(1);
    const rules = resolveSources({ environment, personal: [mine] });
    expect(rules.sources.map((source) => source.id)).toEqual(["mirror", "team"]);
    expect(rules.sources[0]?.trusted).toEqual({ ...OFFICIAL_KEYS, corp: key });
    expect(sourcesFromEnvironment("not json")).toBeUndefined();
    expect(sourcesFromEnvironment(undefined)).toBeUndefined();
  });

  it("lets the organization replace every source, narrow the kinds, or switch it off", () => {
    const policy = {
      sources: [
        {
          id: "intranet",
          name: "内网",
          url: "https://mirror.corp/index.json",
          keys: { corp: key },
        },
      ],
      types: ["theme" as const],
    };
    const rules = resolveSources({ policy, personal: [mine] });
    expect(rules.managed).toBe(true);
    expect(rules.sources.map((source) => [source.id, source.origin])).toEqual([
      ["intranet", "policy"],
    ]);
    expect(rules.types).toEqual(["theme"]);
    expect(resolveSources({ policy: { disabled: true }, personal: [mine] }).disabled).toBe(true);
    // Without sources of its own, the policy leaves the person's list alone.
    expect(resolveSources({ policy: { types: ["theme"] }, personal: [mine] }).sources).toHaveLength(
      2,
    );
  });

  it("drops a second source with the same id", () => {
    const rules = resolveSources({ personal: [{ ...mine, id: "official" }, mine, mine] });
    expect(rules.sources.map((source) => source.id)).toEqual(["official", "team"]);
  });

  it("keeps both official fingerprints fixed on mirrors while trusting additional keys", () => {
    const mirror = {
      ...mine,
      keys: { "kaelvik-official-2026": key, "cirqua-official-2026": key, team: key },
    };
    for (const options of [
      { personal: [mirror] },
      { environment: [mirror] },
      { policy: { sources: [mirror] } },
    ]) {
      const resolved = resolveSources(options).sources.find((source) => source.id === mirror.id);
      expect(resolved?.trusted).toEqual({ ...OFFICIAL_KEYS, team: key });
    }
  });
});
