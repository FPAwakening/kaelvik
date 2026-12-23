import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { buildMarket, generateSigningKey, writeSamplePackages } from "@kaelvik/extensions";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setLocale } from "./i18n.js";
import { Market } from "./market.js";

describe("the desktop's market", () => {
  let root: string;
  const key = generateSigningKey();
  let hashes: Map<string, string>;
  const records: string[][] = [];
  let core:
    | { recordExtension: (target: string, decision: string, detail: string) => Promise<void> }
    | undefined;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "kaelvik-desktop-market-"));
    const packages = await writeSamplePackages(join(root, "src"));
    const index = await buildMarket({
      packages: [packages.hero, packages.theme, packages.skill],
      out: join(root, "market"),
      name: "测试",
      key: { id: "t", privateKey: key.privateKey },
    });
    hashes = new Map(index.extensions.map((entry) => [entry.id, entry.sha256]));
    process.env.KAELVIK_MARKET_SOURCES = JSON.stringify([
      {
        id: "test",
        name: "测试",
        url: pathToFileURL(join(root, "market", "index.json")).toString(),
        keys: { t: key.publicKey },
      },
    ]);
    records.length = 0;
    core = undefined;
  });

  afterEach(async () => {
    delete process.env.KAELVIK_MARKET_SOURCES;
    await rm(root, { recursive: true, force: true });
  });

  const make = () =>
    new Market({ dir: join(root, "data"), appVersion: "0.0.0", auditor: () => core });

  it("holds audit records while no core runs and hands them over to the next one", async () => {
    const market = make();
    expect(
      "state" in
        (await market.install("test", "kaelvik.hero-card", hashes.get("kaelvik.hero-card"))),
    ).toBe(true);
    expect(await readFile(join(root, "data", "audit-pending.jsonl"), "utf8")).toMatch(/installed/);
    core = {
      recordExtension: async (target, decision) => {
        records.push([target, decision]);
      },
    };
    await market.flushAudit(core);
    expect(records).toEqual([["kaelvik.hero-card@1.0.0", "installed"]]);
    await expect(readFile(join(root, "data", "audit-pending.jsonl"), "utf8")).rejects.toThrow();
    await market.setEnabled("kaelvik.hero-card", false);
    expect(records.at(-1)).toEqual(["kaelvik.hero-card@1.0.0", "disabled"]);
  });

  it("turns the hero card's pictures into data URLs", async () => {
    const market = make();
    expect((await market.active()).heroCard).toBeUndefined();
    await market.install("test", "kaelvik.hero-card", hashes.get("kaelvik.hero-card"));
    const card = (await market.active()).heroCard;
    expect(card?.artwork[0]?.src).toMatch(/^data:image\/png;base64,/);
  });

  it("follows a signed policy and keeps its rules for when no project is open", async () => {
    const market = make();
    await market.applyPolicy({ signed: true, managed: true, extensions: { disabled: true } });
    expect((await market.state()).disabled).toBe(true);
    expect(
      await market.install("test", "kaelvik.hero-card", hashes.get("kaelvik.hero-card")),
    ).toEqual({
      error: "组织策略已关闭扩展中心",
    });
    // An unsigned policy on a managed desktop changes nothing; the kept rules apply after a restart.
    await market.applyPolicy({ signed: false, managed: true });
    const again = make();
    expect((await again.state()).disabled).toBe(true);
    // A signed policy that says nothing about extensions lifts them.
    await again.applyPolicy({ signed: true, managed: true });
    expect((await again.state()).disabled).toBe(false);
  });

  it("answers a malformed request with a sentence rather than throwing", async () => {
    const market = make();
    expect(await market.install(1, null, undefined)).toEqual({ error: "请求格式不对" });
    expect(await market.saveSources([{ id: "x", name: "x", url: "javascript:1" }])).toMatchObject({
      error: expect.stringMatching(/https/),
    });
  });

  it("activates an installed skill extension as signed markdown, never code", async () => {
    const market = make();
    const installed = await market.install(
      "test",
      "kaelvik.skill-sample",
      hashes.get("kaelvik.skill-sample"),
    );
    expect("state" in installed).toBe(true);
    const skills = await market.activeSkills();
    expect(skills.length).toBe(1);
    expect(skills[0]?.id).toBe("kaelvik.skill-sample");
    expect(skills[0]?.content).toContain("做某类事的步骤");
    // disabling it takes the skill away from the agent again
    await market.setEnabled("kaelvik.skill-sample", false);
    expect(await market.activeSkills()).toEqual([]);
  });

  it("words the skill in the interface language when the package offers a variant", async () => {
    const market = make();
    await market.install("test", "kaelvik.skill-sample", hashes.get("kaelvik.skill-sample"));
    try {
      setLocale("en");
      const [english] = await market.activeSkills();
      expect(english?.content).toContain("Steps for doing a kind of work");
      expect(english?.content).not.toContain("做某类事");
      // A locale no variant covers keeps the publisher's own entry wording.
      setLocale("ja");
      expect((await market.activeSkills())[0]?.content).toContain("做某类事的步骤");
      setLocale("zh-CN");
      expect((await market.activeSkills())[0]?.content).toContain("做某类事的步骤");
    } finally {
      setLocale("zh-CN");
    }
  });

  const author = () => ({
    id: "author",
    name: "Studio",
    url: pathToFileURL(join(root, "market", "index.json")).toString(),
    keys: { t: key.publicKey },
  });

  it("binds one-time trust to the exact source, key and revision, and audits only the fingerprint", async () => {
    process.env.KAELVIK_MARKET_SOURCES = "[]";
    const market = make();
    const source = author();
    const { sourceRevision: revision } = await market.state();
    const fp = createHash("sha256").update(Buffer.from(key.publicKey, "hex")).digest("hex");
    const proposal = await market.reviewSources([source], revision);
    if ("error" in proposal) throw new Error(proposal.error);
    expect(proposal.changes).toEqual([
      { action: "trust", sourceId: "author", url: source.url, keyId: "t", fingerprint: fp },
    ]);
    expect(await market.saveSources([source], revision)).toHaveProperty("error");
    expect(
      await market.saveSources(
        [{ ...source, keys: { t: generateSigningKey().publicKey } }],
        revision,
        proposal.token,
      ),
    ).toHaveProperty("error");
    expect(await market.saveSources([source], revision, proposal.token)).toHaveProperty("error");
    expect((await market.state()).personal).toEqual([]);
    const ticket = await market.reviewSources([source], revision);
    if ("error" in ticket) throw new Error(ticket.error);
    expect(await market.saveSources([source], revision, ticket.token)).toHaveProperty("state");
    expect(await market.saveSources([], revision)).toHaveProperty("error");
    const current = (await market.state()).sourceRevision;
    expect(
      await market.reviewSources([{ ...source, url: `${source.url}?mirror` }], current),
    ).toMatchObject({
      changes: [
        { action: "revoke", fingerprint: fp },
        { action: "trust", fingerprint: fp },
      ],
    });
    const id = "kaelvik.skill-sample";
    expect(await market.details(source.id, id, "0".repeat(64))).toHaveProperty("error");
    expect(await market.install(source.id, id, "0".repeat(64))).toHaveProperty("error");
    expect(await market.install(source.id, id, hashes.get(id))).toHaveProperty("state");
    expect(await make().activeSkills()).toMatchObject([{ id }]);
    const revoke = await market.reviewSources([], current);
    if ("error" in revoke) throw new Error(revoke.error);
    expect(await market.saveSources([], current, revoke.token)).toHaveProperty("state");
    expect(await make().activeSkills()).toEqual([]);
    expect(await market.saveSources([source], revision, ticket.token)).toHaveProperty("error");
    const audit = await readFile(join(root, "data", "audit-pending.jsonl"), "utf8");
    expect(audit).toContain("trusted");
    expect(audit).toContain("revoked");
    expect(audit).toContain(fp);
    expect(audit).not.toContain(source.url);
    expect(audit).not.toContain(key.publicKey);
  });

  it("rejects personal edits when a managed policy arrived during review or before startup", async () => {
    const market = make();
    const sources = [author()];
    const { sourceRevision: revision } = await market.state();
    const proposal = await market.reviewSources(sources, revision);
    if ("error" in proposal) throw new Error(proposal.error);
    await market.applyPolicy({ signed: true, managed: true, extensions: { sources: [] } });
    expect(await market.saveSources(sources, revision, proposal.token)).toHaveProperty("error");
    expect(await make().reviewSources(sources, revision)).toHaveProperty("error");
    expect(await make().state()).toMatchObject({ managed: true, personal: [] });
    await market.applyPolicy({ signed: true, managed: true, extensions: { disabled: true } });
    expect(await market.saveSources([], revision)).toHaveProperty("error");
    await market.applyPolicy({ signed: true, managed: true });
    expect(await market.saveSources(sources, revision, proposal.token)).toHaveProperty("error");
  });
});
