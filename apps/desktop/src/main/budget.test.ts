import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelClient } from "@kaelvik/engine";
import { afterEach, describe, expect, it, vi } from "vitest";
import { budgetGate } from "./budget.js";
import { t } from "./i18n.js";
import { RunSpend } from "./run-spend.js";
import { UsageLedger } from "./usage-ledger.js";

const directories: string[] = [];
const session = { project: "project-a", id: "thread" };
const usage = { inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 };

function ledgerFile() {
  const dir = mkdtempSync(join(tmpdir(), "kaelvik-budget-"));
  directories.push(dir);
  return join(dir, "ledger.jsonl");
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function charge(run: RunSpend, name: string, price?: number) {
  const profile = {
    name,
    apiKey: "not-for-storage",
    ...(price === undefined ? {} : { inputPrice: price, outputPrice: price }),
  };
  const client: ModelClient = {
    name,
    vision: false,
    async *stream() {
      yield { type: "finish", usage, stopReason: "end" };
    },
  };
  const tracked = run.track(client, profile);
  expect(tracked.vision).toBe(false);
  const request = { system: "private instructions", messages: [], tools: [] };
  for await (const event of tracked.stream(request, new AbortController().signal)) {
    expect(event.type).toBe("finish");
  }
}

describe("spending caps", () => {
  it("counts a mixed run once across windows and restores only the matching project and session", async () => {
    const file = ledgerFile();
    const ledger = new UsageLedger(file);
    ledger.add(usage, { project: "other", session: session.id, cost: 1 });
    const run = new RunSpend();
    const stop = ledger.track(run, session.project, session.id);
    await charge(run, "main", 1);
    expect(ledger.budget(session.project, session.id).conversation.tokens).toBe(110);
    await charge(run, "backup", 3);
    expect(ledger.budget(session.project, "other").daily.tokens).toBe(330);
    stop();
    const total = ledger.budget(session.project, session.id);
    expect(total.conversation.tokens).toBe(220);
    expect(total.conversation.cost).toBeCloseTo(0.00044, 10);
    expect(total.daily.tokens).toBe(330);
    expect(total.daily.cost).toBeCloseTo(1.00044, 10);
    const restored = new UsageLedger(file);
    expect(restored.budget(session.project, session.id)).toEqual(total);
    expect(restored.budget(session.project, "other").conversation.tokens).toBe(0);
    const stats = restored.insights("all");
    expect(stats.totals.runs).toBe(2);
    expect(stats.models).toMatchObject([
      { name: "main", runs: 1, inputTokens: 100, cost: 0.00011 },
      { name: "backup", runs: 1, inputTokens: 100, cost: 0.00033 },
    ]);
    expect(readFileSync(file, "utf8")).not.toMatch(/not-for-storage|private instructions/);
  });

  it("recovers each confirmed call after a crash before the run ends", async () => {
    const file = ledgerFile();
    const ledger = new UsageLedger(file);
    const run = new RunSpend();
    ledger.track(run, session.project, session.id);
    await charge(run, "main", 1);
    await charge(run, "backup", 3);
    expect(readFileSync(`${file}.pending`, "utf8")).not.toMatch(
      /not-for-storage|private instructions/,
    );
    const restarted = new UsageLedger(file);
    expect(restarted.insights("all").totals).toMatchObject({ runs: 1, inputTokens: 200 });
    expect(restarted.budget(session.project, session.id).conversation.cost).toBeCloseTo(
      0.00044,
      10,
    );
    expect(restarted.insights("all").models.map((row) => row.name)).toEqual(["main", "backup"]);
  });

  it("blocks capped calls while writes fail and recovers all charges without double counting", async () => {
    const file = ledgerFile();
    const ledger = new UsageLedger(file);
    const info = { project: session.project, session: session.id };
    mkdirSync(file);
    ledger.add({ ...usage, outputTokens: 20 }, info);
    expect(ledger.insights("all").incomplete).toBe(true);
    expect(ledger.budget(session.project, session.id).conversation.tokens).toBe(120);
    const gate = budgetGate(
      session,
      { dailyTokens: 1000 },
      ledger,
      new AbortController().signal,
      async () => false,
    );
    expect(await gate?.()).toBe(t("main.budget.incomplete"));
    rmdirSync(file);
    ledger.add({ inputTokens: 10, outputTokens: 2, cachedInputTokens: 0 }, info);
    expect(await gate?.()).toBeUndefined();
    expect(ledger.budget(session.project, session.id).conversation.tokens).toBe(132);
    const restarted = new UsageLedger(file);
    expect(restarted.budget(session.project, session.id).conversation.tokens).toBe(132);
    expect(restarted.insights("all").totals.runs).toBe(2);
    expect(restarted.incomplete).toBe(false);
  });

  it("retries an unwritable checkpoint while idle and keeps concurrent runs separate", async () => {
    vi.useFakeTimers();
    const file = ledgerFile();
    const ledger = new UsageLedger(file);
    mkdirSync(`${file}.pending`);
    const first = new RunSpend();
    const second = new RunSpend();
    const stop = ledger.track(first, session.project, "one");
    const finish = ledger.track(second, session.project, "two");
    await charge(first, "main");
    await charge(second, "main");
    stop();
    expect(ledger.incomplete).toBe(true);
    rmdirSync(`${file}.pending`);
    vi.advanceTimersByTime(10_000);
    expect(ledger.incomplete).toBe(false);
    expect(JSON.parse(readFileSync(file, "utf8")).session).toBe("one");
    expect(JSON.parse(readFileSync(`${file}.pending`, "utf8"))).toMatchObject([{ session: "two" }]);
    await charge(second, "backup");
    finish();
    finish();
    const restored = new UsageLedger(file);
    expect(restored.budget(session.project, "two").conversation.tokens).toBe(220);
    expect(restored.insights("all").totals).toMatchObject({ runs: 2, inputTokens: 300 });
  });

  it("replays an outbox after a torn append or a lost acknowledgement exactly once", () => {
    const file = ledgerFile();
    const ledger = new UsageLedger(file);
    ledger.add(usage, { project: session.project, session: session.id, model: "预算测试" });
    const line = readFileSync(file, "utf8").trim();
    const bytes = Buffer.from(line);
    const splitCharacter = bytes.subarray(0, bytes.indexOf("预") + 1);
    for (const prefix of ["", line.slice(0, 56), splitCharacter, line, `${line}\n`]) {
      writeFileSync(file, prefix);
      writeFileSync(`${file}.pending`, `[${line}]`);
      const restarted = new UsageLedger(file);
      expect(restarted.budget(session.project, session.id).conversation.tokens).toBe(110);
      expect(restarted.insights("all").totals.runs).toBe(1);
      expect(restarted.incomplete).toBe(false);
      expect(readFileSync(file, "utf8")).toBe(`${line}\n`);
    }
  });

  it("does not merge a new charge into a legacy ledger without a trailing newline", () => {
    const file = ledgerFile();
    const info = { project: session.project, session: session.id };
    writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), usage, ...info }));
    const ledger = new UsageLedger(file);
    expect(ledger.budget(session.project, session.id).conversation.tokens).toBe(110);
    ledger.add(usage, info);
    const restarted = new UsageLedger(file);
    expect(restarted.budget(session.project, session.id).conversation.tokens).toBe(220);
    expect(restarted.incomplete).toBe(false);
  });

  it("does not present an unpriced fallback as free or use the main model's rates", async () => {
    const ledger = new UsageLedger(ledgerFile());
    const run = new RunSpend();
    await charge(run, "main", 1);
    await charge(run, "unpriced");
    ledger.add(run.usage, { project: session.project, session: session.id, ...run.detail() });
    const stats = ledger.insights("all");
    expect(stats.totals).toMatchObject({ partial: true, cost: 0.00011, runs: 1 });
    expect(stats.sessions[0]?.partial).toBe(true);
    expect(stats.projects[0]?.partial).toBe(true);
    expect(stats.models.find((row) => row.name === "unpriced")?.pricedRuns).toBe(0);
  });

  it("requires separate approvals for coincident conversation and daily limits", async () => {
    const ledger = new UsageLedger(ledgerFile());
    ledger.add(usage, { project: session.project, session: session.id, cost: 1 });
    const options: string[][] = [];
    const gate = budgetGate(
      { ...session },
      { sessionTokens: 110, dailyCost: 1 },
      ledger,
      new AbortController().signal,
      async (_, choices) => {
        options.push(choices);
        return options.length === 1 ? { approved: true, answer: t("gate.budget.session") } : false;
      },
    );
    expect(await gate?.()).toBe(t("main.budget.over"));
    expect(options).toEqual([
      [t("gate.budget.once"), t("gate.budget.session"), t("gate.budget.day")],
      [t("gate.budget.once"), t("gate.budget.day")],
    ]);
  });

  it("never carries a run exception into the next run", async () => {
    const ledger = new UsageLedger(ledgerFile());
    ledger.add(usage, { project: session.project, session: session.id });
    const owner = { ...session };
    const gate = () =>
      budgetGate(owner, { sessionTokens: 100 }, ledger, new AbortController().signal, async () =>
        ++prompts === 1 ? { approved: true, answer: t("gate.budget.once") } : false,
      );
    let prompts = 0;
    const first = gate();
    expect(await first?.()).toBeUndefined();
    expect(await first?.()).toBeUndefined();
    expect(await gate()?.()).toBe(t("main.budget.over"));
    expect(prompts).toBe(2);
  });
});
