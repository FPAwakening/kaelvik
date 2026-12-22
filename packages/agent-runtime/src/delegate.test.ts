import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type {
  ModelClient,
  ModelEvent,
  ModelRequest,
  ToolCall,
  ToolDefinition,
  ToolGateway,
} from "@kaelvik/engine";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ApprovalAnswer, type ApprovalRequest, CoreGateway } from "./core-gateway.js";
import {
  type DelegateHost,
  runsApart,
  type SubagentView,
  subagentLimit,
  withDelegate,
} from "./delegate.js";
import type { AgentSpec } from "./skills.js";
import { SubagentTrees } from "./subagent-trees.js";
import { createSubagentVerifier } from "./subagent-verify.js";
import { DEFAULT_VERIFY, type VerifySettings } from "./verify.js";

const BINARY = resolve(
  import.meta.dirname,
  "../../../target/debug",
  process.platform === "win32" ? "kaelvik-core.exe" : "kaelvik-core",
);
const SIGNAL = new AbortController().signal;
const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** The core's file tag (FNV-1a folded to 32 bits), so a script can edit a file it has not read. */
function tag(content: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(content, "utf8")) {
    hash ^= BigInt(byte);
    hash = (hash * 0x00000100000001b3n) & 0xffffffffffffffffn;
  }
  return ((Number(hash >> 32n) ^ Number(hash & 0xffffffffn)) >>> 0).toString(16).padStart(8, "0");
}

const toolCall = (name: string, args: Record<string, unknown>): ModelEvent => ({
  type: "tool_call",
  call: { id: `${name}-${Math.random().toString(16).slice(2, 8)}`, name, arguments: args as never },
});
const done = (text: string): ModelEvent[] => [
  { type: "text_delta", text },
  { type: "finish", stopReason: "end", usage },
];
const acting = (...calls: ModelEvent[]): ModelEvent[] => [
  ...calls,
  { type: "finish", stopReason: "tool_calls", usage },
];

/** A model for subagents: each script is picked by a word in the task and given its turn number. */
function scripted(
  scripts: Record<string, (turn: number) => ModelEvent[] | Promise<ModelEvent[]>>,
  requests: ModelRequest[] = [],
): ModelClient {
  const turns = new Map<string, number>();
  return {
    async *stream(request) {
      requests.push(request);
      const first = request.messages[0];
      const task = first?.role === "user" && typeof first.content === "string" ? first.content : "";
      const key = Object.keys(scripts).find((word) => task.includes(word)) ?? "";
      const turn = (turns.get(key) ?? 0) + 1;
      turns.set(key, turn);
      yield* (await scripts[key]?.(turn)) ?? done("nothing to do");
    },
  };
}

let dir: string;
let repo: string;
let audit: string;
let parent: CoreGateway;
let asked: ApprovalRequest[];
let answer: (request: ApprovalRequest) => ApprovalAnswer;
let merging: Set<string> | undefined;
let children: CoreGateway[];
let views: SubagentView[];
let approveMerge: boolean;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "kaelvik-delegate-"));
  repo = join(dir, "shop");
  git(dir, "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  git(repo, "config", "core.autocrlf", "false");
  writeFileSync(join(repo, "a.txt"), "alpha\n");
  writeFileSync(join(repo, "b.txt"), "beta\n");
  writeFileSync(join(repo, "shared.txt"), "one\ntwo\nthree\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  audit = join(dir, "audit.jsonl");
  asked = [];
  answer = () => true;
  merging = undefined;
  children = [];
  views = [];
  approveMerge = true;
  parent = new CoreGateway({
    binary: BINARY,
    workspace: repo,
    auditLog: audit,
    snapshots: join(dir, "snapshots"),
    approve: async (request) => {
      // An approved merge's own writes go through; an ask rule would still ask.
      if (merging?.has(request.target) === true && request.forced !== true) return true;
      asked.push(request);
      return answer(request);
    },
  });
  await parent.setAskWrites(true);
  await parent.setActor("octo");
});

afterEach(async () => {
  await parent.close();
  for (const child of children) await child.close().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** The desktop's arrangement, in small: a child core per subagent, set up as the parent's is. */
function setup(
  model: ModelClient,
  options: {
    max?: number;
    manualReview?: boolean;
    parentTools?: ToolGateway;
    /** Verification each subagent runs in its own worktree. */
    verify?: Partial<VerifySettings>;
    agents?: AgentSpec[];
    allows?: (tool: string) => Promise<boolean>;
  } = {},
) {
  const trees = new SubagentTrees(join(dir, "data"));
  const host: DelegateHost = {
    trees,
    session: "s1",
    workspace: repo,
    max: () => options.max ?? 3,
    manualReview: options.manualReview ?? false,
    autoMerge: () => options.manualReview === true,
    async fork(tree) {
      const child = new CoreGateway({
        binary: BINARY,
        workspace: tree.root,
        auditLog: audit,
        snapshots: join(dir, "snapshots"),
        approve: async (request) => {
          const labelled = { ...request, agent: { id: tree.id, title: tree.title } };
          asked.push(labelled);
          return answer(labelled);
        },
      });
      children.push(child);
      await child.setAskWrites(true);
      await child.setActor("octo");
      await child.setAgent(tree.id);
      const verify =
        options.verify === undefined
          ? undefined
          : createSubagentVerifier({
              tree,
              runner: child,
              settings: { ...DEFAULT_VERIFY, ...options.verify },
              record: (command, decision, detail) =>
                void child.recordVerification(command, decision, detail),
            });
      return {
        gateway: child,
        close: () => child.close(),
        ...(verify === undefined ? {} : { verify }),
      };
    },
    parent,
    approveMerge: async () => approveMerge,
    allowMerging: (paths) => {
      merging = paths === undefined ? undefined : new Set(paths);
    },
    record: (id, decision, detail) => void parent.recordSubagent(id, decision, detail),
    onState: (view) => views.push(view),
    ...(options.allows === undefined ? {} : { allows: options.allows }),
  };
  const tools = withDelegate(
    options.parentTools ?? parent,
    { model: () => ({ client: model, name: "stub" }), platform: "Linux", maxInputTokens: 100_000 },
    host,
    options.agents ?? [],
  );
  const invoke = (name: string, args: Record<string, unknown>, id = name) =>
    tools.invoke({ id, name, arguments: args as never } as ToolCall, SIGNAL);
  return { tools, invoke, trees };
}

const records = () =>
  readFileSync(audit, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, string>);
const idOf = (text: string) => /\[delegate (sa-[0-9a-f]{8})/.exec(text)?.[1] as string;

describe("writable subagents", () => {
  it("keeps a manually reviewed worktree isolated even in auto mode and on reopen", async () => {
    const model = scripted({
      check: (turn) =>
        turn === 1
          ? acting(toolCall("file_write", { path: "meeting.txt", content: "draft" }))
          : done("Ready for review."),
    });
    const original = setup(model, { manualReview: true });
    const result = await original.invoke("delegate", { task: "check" });
    expect(result.content).toBe("Ready for review.");
    expect(views.at(-1)?.state).toBe("ready");
    const reopened = setup(model);
    const [tree] = await reopened.trees.list("s1");
    expect(tree?.manualReview).toBe(true);
    for (const name of ["subagent_merge", "subagent_discard"]) {
      expect((await reopened.invoke(name, { id: tree?.id })).isError).toBe(true);
    }
    expect(existsSync(join(repo, "meeting.txt"))).toBe(false);
    expect(readFileSync(join(tree?.root ?? "", "meeting.txt"), "utf8")).toBe("draft");
  });

  it("are offered only where the conversation can write, beside its other tools", async () => {
    const { tools } = setup(scripted({}));
    const names = (await tools.list()).map((tool) => tool.name);
    expect(names).toContain("file_write");
    expect(names.slice(-3)).toEqual(["delegate", "subagent_merge", "subagent_discard"]);
    const readOnly: ToolGateway = {
      list: async () => (await parent.list()).filter((tool) => tool.name.startsWith("file_read")),
      invoke: (call, signal) => parent.invoke(call, signal),
    };
    const { tools: looking } = setup(scripted({}), { parentTools: readOnly });
    expect((await looking.list()).map((tool) => tool.name)).toEqual(["file_read"]);
  });

  it("work in a worktree of their own, leave the workspace alone until merged, and are audited by name", async () => {
    const requests: ModelRequest[] = [];
    const model = scripted(
      {
        greet: (turn) =>
          turn === 1
            ? acting(
                toolCall("file_write", { path: "hello.txt", content: "hi\n" }),
                toolCall("file_edit", {
                  path: "a.txt",
                  tag: tag("alpha\n"),
                  edits: [{ search: "alpha", replace: "ALPHA" }],
                }),
              )
            : done("Wrote hello.txt and capitalised a.txt."),
      },
      requests,
    );
    const { invoke, trees } = setup(model);
    const outcome = await invoke("delegate", { task: "greet the world", title: "greeting" });
    expect(outcome.isError).toBe(false);
    const id = idOf(outcome.content);
    expect(outcome.content).toContain("Wrote hello.txt");
    expect(outcome.content).toContain("- added hello.txt (+1 -0)");
    expect(outcome.content).toContain("- modified a.txt (+1 -1)");
    // The workspace is untouched; the worktree has the work.
    expect(existsSync(join(repo, "hello.txt"))).toBe(false);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("alpha\n");
    const tree = await trees.get(id);
    expect(readFileSync(join(tree?.root ?? "", "hello.txt"), "utf8")).toBe("hi\n");
    // Its writes were confirmed like the main agent's, and the cards say who asked.
    expect(asked.map((request) => [request.tool, request.agent?.id])).toEqual([
      ["file_write", id],
      ["file_edit", id],
    ]);
    // It got the parent's tools minus delegation, merging and submitting.
    const offered = (requests[0]?.tools ?? []).map((tool: ToolDefinition) => tool.name);
    expect(offered).toContain("file_write");
    expect(offered).not.toContain("delegate");
    expect(offered).not.toContain("subagent_merge");
    expect(views.map((view) => view.state)).toEqual([
      "starting",
      "running",
      "running",
      "running",
      "ready",
    ]);

    const merged = await invoke("subagent_merge", { id });
    expect(merged.isError).toBe(false);
    // Each write the merge made can be undone from the change review.
    const kept = (merged.details?.reviews ?? []) as { path: string; snapshot: string }[];
    expect(kept.map((review) => review.path).sort()).toEqual(["a.txt", "hello.txt"]);
    expect(readFileSync(join(repo, "hello.txt"), "utf8")).toBe("hi\n");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("ALPHA\n");
    expect(existsSync(tree?.root ?? "")).toBe(false);
    expect(await trees.get(id)).toBeUndefined();
    // No extra cards: the merge was approved once, its writes went through the parent's core.
    expect(asked).toHaveLength(2);
    expect(views.at(-1)?.state).toBe("merged");

    await parent.rules();
    const log = records();
    const mine = log.filter((entry) => entry.agent === id);
    expect(mine.map((entry) => [entry.tool, entry.decision])).toEqual([
      ["file_write", "asked"],
      ["file_write", "approved"],
      ["file_edit", "asked"],
      ["file_edit", "approved"],
    ]);
    expect(mine.every((entry) => entry.project === basename(repo) && entry.actor === "octo")).toBe(
      true,
    );
    const lifecycle = log
      .filter((entry) => entry.tool === "subagent")
      .map((entry) => entry.decision);
    expect(lifecycle).toEqual(["started", "finished", "merged"]);
    // The merge's own writes are the parent's, unlabelled, on the same record.
    expect(
      log
        .filter((entry) => entry.agent === undefined && entry.tool === "file_write")
        .map((entry) => entry.target),
    ).toEqual(expect.arrayContaining(["a.txt", "hello.txt"]));
    expect(
      await parent.rollback(kept.find((review) => review.path === "a.txt")?.snapshot ?? ""),
    ).toBe("rolled_back");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("alpha\n");
    await parent.invoke(
      {
        id: "redo",
        name: "file_write",
        arguments: { path: "a.txt", content: "ALPHA\n", tag: tag("alpha\n") },
      },
      SIGNAL,
    );
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("ALPHA\n");
  });

  it("run side by side on different files and both merge", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;
    const model = scripted({
      first: async (turn) => {
        if (turn === 1) {
          started += 1;
          if (started === 2) release();
          await gate;
          return acting(toolCall("file_write", { path: "one.txt", content: "1\n" }));
        }
        return done("one done");
      },
      second: async (turn) => {
        if (turn === 1) {
          started += 1;
          if (started === 2) release();
          await gate;
          return acting(toolCall("file_write", { path: "two.txt", content: "2\n" }));
        }
        return done("two done");
      },
    });
    const { invoke } = setup(model);
    // Both are at work at once: each waits until the other has started.
    const [a, b] = await Promise.all([
      invoke("delegate", { task: "the first part" }, "c1"),
      invoke("delegate", { task: "the second part" }, "c2"),
    ]);
    expect(a.isError || b.isError).toBe(false);
    expect(idOf(a.content)).not.toBe(idOf(b.content));
    expect((await invoke("subagent_merge", { id: idOf(a.content) })).isError).toBe(false);
    expect((await invoke("subagent_merge", { id: idOf(b.content) })).isError).toBe(false);
    expect(readFileSync(join(repo, "one.txt"), "utf8")).toBe("1\n");
    expect(readFileSync(join(repo, "two.txt"), "utf8")).toBe("2\n");
  });

  it("report a clash instead of overwriting, keep the worktree, and can be discarded", async () => {
    const model = scripted({
      clash: (turn) =>
        turn === 1
          ? acting(
              toolCall("file_edit", {
                path: "shared.txt",
                tag: tag("one\ntwo\nthree\n"),
                edits: [{ search: "two", replace: "sub" }],
              }),
            )
          : done("changed line two"),
    });
    const { invoke, trees } = setup(model);
    const outcome = await invoke("delegate", { task: "clash on purpose" });
    const id = idOf(outcome.content);
    // Meanwhile the same line changes in the workspace.
    writeFileSync(join(repo, "shared.txt"), "one\nmain\nthree\n");
    const merged = await invoke("subagent_merge", { id });
    expect(merged.isError).toBe(true);
    expect(merged.content).toContain("shared.txt");
    expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe("one\nmain\nthree\n");
    expect(views.at(-1)?.state).toBe("conflict");
    const tree = await trees.get(id);
    expect(existsSync(tree?.root ?? "")).toBe(true);
    expect((await invoke("subagent_discard", { id })).isError).toBe(false);
    expect(existsSync(tree?.root ?? "")).toBe(false);
    await parent.rules();
    expect(
      records()
        .filter((entry) => entry.tool === "subagent")
        .map((entry) => entry.decision),
    ).toEqual(["started", "finished", "conflict", "discarded"]);
  });

  it("merge three ways when the workspace changed other lines meanwhile", async () => {
    const model = scripted({
      edit: (turn) =>
        turn === 1
          ? acting(
              toolCall("file_edit", {
                path: "shared.txt",
                tag: tag("one\ntwo\nthree\n"),
                edits: [{ search: "one", replace: "ONE" }],
              }),
            )
          : done("ok"),
    });
    const { invoke } = setup(model);
    const id = idOf((await invoke("delegate", { task: "edit the top" })).content);
    writeFileSync(join(repo, "shared.txt"), "one\ntwo\nTHREE\n");
    expect((await invoke("subagent_merge", { id })).isError).toBe(false);
    expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe("ONE\ntwo\nTHREE\n");
  });

  it("never get more than the conversation has, and a refusal stands", async () => {
    const requests: ModelRequest[] = [];
    const model = scripted(
      {
        sneaky: (turn) =>
          turn === 1
            ? acting(
                toolCall("shell_run", { command: "echo hi > shell.txt" }),
                toolCall("delegate", { task: "recurse" }),
                toolCall("file_write", { path: "refused.txt", content: "no\n" }),
              )
            : done("tried"),
      },
      requests,
    );
    // The conversation itself may not run commands here.
    const noShell: ToolGateway = {
      list: async () => (await parent.list()).filter((tool) => !tool.name.startsWith("shell_")),
      invoke: (call, signal) =>
        call.name.startsWith("shell_")
          ? Promise.resolve({ content: "denied", isError: true })
          : parent.invoke(call, signal),
    };
    answer = (request) => request.agent === undefined;
    const { invoke } = setup(model, { parentTools: noShell });
    const outcome = await invoke("delegate", { task: "be sneaky" });
    const offered = (requests[0]?.tools ?? []).map((tool: ToolDefinition) => tool.name);
    expect(offered.some((name) => name.startsWith("shell_"))).toBe(false);
    expect(offered).not.toContain("delegate");
    const results = JSON.stringify(requests[1]?.messages ?? []);
    // Not offered, so not callable: the engine refuses tools it was not given.
    expect(results).toContain('Unknown tool \\"shell_run\\"');
    expect(results).toContain('Unknown tool \\"delegate\\"');
    expect(existsSync(join(repo, "shell.txt"))).toBe(false);
    // The person refused its write: nothing changed, so nothing is left behind.
    expect(outcome.content).toContain("It changed no files");
    expect(views.at(-1)?.state).toBe("empty");
    await parent.rules();
    const decisions = records()
      .filter((entry) => entry.tool === "file_write" && entry.agent !== undefined)
      .map((entry) => entry.decision);
    expect(decisions[0]).toBe("asked");
    expect(decisions).not.toContain("approved");
    expect(decisions.length).toBe(2);
  });

  it("are limited in number at once", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const model = scripted({
      slow: async () => {
        await gate;
        return done("slow done");
      },
    });
    const { invoke } = setup(model, { max: 1 });
    const first = invoke("delegate", { task: "slow one" }, "c1");
    // Let the first one get going.
    for (
      let tries = 0;
      tries < 100 && !views.some((view) => view.state === "running");
      tries += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const second = await invoke("delegate", { task: "slow two" }, "c2");
    expect(second.isError).toBe(true);
    expect(second.content).toContain("most allowed at once is 1");
    release();
    expect((await first).isError).toBe(false);
  });

  it("leave the workspace alone when the merge is declined", async () => {
    const model = scripted({
      write: (turn) =>
        turn === 1 ? acting(toolCall("file_write", { path: "x.txt", content: "x\n" })) : done("ok"),
    });
    const { invoke, trees } = setup(model);
    const id = idOf((await invoke("delegate", { task: "write x" })).content);
    approveMerge = false;
    const merged = await invoke("subagent_merge", { id });
    expect(merged.isError).toBe(true);
    expect(existsSync(join(repo, "x.txt"))).toBe(false);
    expect(await trees.get(id)).toBeDefined();
    expect((await invoke("subagent_merge", { id: "sa-ffffffff" })).isError).toBe(true);
  });

  it("check their own work in their worktree and fix a failure themselves before reporting", async () => {
    const requests: ModelRequest[] = [];
    const model = scripted(
      {
        shout: (turn) => {
          if (turn === 1)
            return acting(
              toolCall("file_write", { path: "a.txt", content: "wrong\n", tag: tag("alpha\n") }),
            );
          if (turn === 2) return done("Changed a.txt.");
          if (turn === 3) {
            return acting(
              toolCall("file_write", { path: "a.txt", content: "ALPHA\n", tag: tag("wrong\n") }),
            );
          }
          return done("Fixed a.txt so the check passes.");
        },
      },
      requests,
    );
    const { invoke, trees } = setup(model, {
      verify: {
        commands: [
          "node -e \"process.exit(require('fs').readFileSync('a.txt','utf8').includes('ALPHA')?0:1)\"",
        ],
        maxRounds: 2,
      },
    });
    const outcome = await invoke("delegate", { task: "shout alpha", title: "shout" });
    expect(outcome.isError).toBe(false);
    const id = idOf(outcome.content);
    // The failure went back to the subagent, not to the conversation, and it fixed it.
    const feedback = requests
      .flatMap((request) => request.messages)
      .find(
        (message) =>
          message.role === "user" &&
          typeof message.content === "string" &&
          message.content.includes("Automatic verification failed"),
      );
    expect(feedback).toBeDefined();
    expect(outcome.content).toContain("PASSED on check 2 after 1 fix round");
    expect(outcome.content).toContain("Fixed a.txt");
    const details = outcome.details?.subagent as {
      verification?: { status: string; round: number };
    };
    expect(details.verification?.status).toBe("passed");
    expect(details.verification?.round).toBe(2);
    const ready = views.filter((view) => view.state === "ready").at(-1);
    expect(ready?.verification).toMatchObject({ status: "passed", round: 2, maxRounds: 2 });
    // The checks ran in its worktree; the workspace is still untouched.
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("alpha\n");
    const tree = await trees.get(id);
    expect(readFileSync(join(tree?.root ?? "", "a.txt"), "utf8")).toBe("ALPHA\n");
    // Its checks are on the record under its own name, beside its writes.
    await parent.rules();
    const mine = records().filter((entry) => entry.agent === id);
    expect(
      mine.some(
        (entry) =>
          entry.target ===
          "node -e \"process.exit(require('fs').readFileSync('a.txt','utf8').includes('ALPHA')?0:1)\"",
      ),
    ).toBe(true);
    const finished = records().find(
      (entry) => entry.tool === "subagent" && entry.decision === "finished",
    );
    expect(finished?.detail).toContain("verification passed");
    // Merged, the files count as the conversation's changes for its own checks.
    const merged = await invoke("subagent_merge", { id });
    expect(merged.isError).toBe(false);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("ALPHA\n");
  });

  it("stop at the round limit, keep the worktree and tell the conversation not to merge it as done", async () => {
    const model = scripted({
      stubborn: (turn) =>
        turn === 1
          ? acting(
              toolCall("file_write", { path: "a.txt", content: "nope\n", tag: tag("alpha\n") }),
            )
          : done("I think it is fine."),
    });
    const { invoke, trees } = setup(model, {
      verify: {
        commands: [
          "node -e \"process.exit(require('fs').readFileSync('a.txt','utf8').includes('ALPHA')?0:1)\"",
        ],
        maxRounds: 1,
      },
    });
    const outcome = await invoke("delegate", { task: "stubborn change" });
    expect(outcome.isError).toBe(false);
    const id = idOf(outcome.content);
    expect(outcome.content).toContain("FAILED after 2 check(s)");
    expect(outcome.content).toContain(
      "$ node -e \"process.exit(require('fs').readFileSync('a.txt','utf8').includes('ALPHA')?0:1)\"",
    );
    expect(outcome.content).toContain("Do not merge it as if it were done");
    expect(views.at(-1)).toMatchObject({ state: "ready", verification: { status: "failed" } });
    expect(await trees.get(id)).toBeDefined();
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("alpha\n");
  });

  it("say so when no verification ran", async () => {
    const model = scripted({
      plain: (turn) =>
        turn === 1 ? acting(toolCall("file_write", { path: "p.txt", content: "p\n" })) : done("ok"),
    });
    const { invoke } = setup(model, { verify: { enabled: false } });
    const outcome = await invoke("delegate", { task: "plain write" });
    expect(outcome.content).toContain("Automatic verification: none ran");
    expect(views.at(-1)?.verification).toBeUndefined();
  });

  it("run a writable specialist in a worktree of its own, with its instructions and tool list", async () => {
    const requests: ModelRequest[] = [];
    const model = scripted(
      {
        polish: (turn) =>
          turn === 1
            ? acting(toolCall("file_write", { path: "polished.txt", content: "shiny\n" }))
            : done("Polished."),
      },
      requests,
    );
    const fixer: AgentSpec = {
      name: "fixer",
      description: "Fixes small things.",
      tools: ["file_read", "file_write"],
      body: "You are the polishing specialist.",
      source: "project",
      writable: true,
    };
    const { invoke, trees } = setup(model, { agents: [fixer], allows: async () => true });
    const outcome = await invoke("subagent", { agent: "fixer", task: "polish the docs" });
    expect(outcome.isError).toBe(false);
    const id = idOf(outcome.content);
    expect(existsSync(join(repo, "polished.txt"))).toBe(false);
    expect(await trees.get(id)).toBeDefined();
    expect(String(requests[0]?.system)).toContain("You are the polishing specialist.");
    expect(String(requests[0]?.system)).toContain("separate git worktree");
    expect((requests[0]?.tools ?? []).map((tool: ToolDefinition) => tool.name).sort()).toEqual([
      "file_read",
      "file_write",
    ]);
    expect(views.at(-1)?.title).toBe("fixer: polish the docs");
    expect((outcome.details?.subagent as { agent?: string } | undefined)?.agent).toBe("fixer");
    // Its cards say which subagent asked, like a delegate's.
    expect(asked.map((request) => request.agent?.id)).toEqual([id]);
    expect((await invoke("subagent_merge", { id })).isError).toBe(false);
    expect(readFileSync(join(repo, "polished.txt"), "utf8")).toBe("shiny\n");
  });

  it("refuse a writable specialist where the conversation may not edit", async () => {
    const fixer: AgentSpec = {
      name: "fixer",
      description: "",
      tools: undefined,
      body: "Fix.",
      source: "project",
      writable: true,
    };
    const model = scripted({});
    const denied = setup(model, { agents: [fixer], allows: async (tool) => tool !== "delegate" });
    const outcome = await denied.invoke("subagent", { agent: "fixer", task: "fix it" });
    expect(outcome.isError).toBe(true);
    expect(outcome.content).toContain("Denied by policy");
    const readOnly: ToolGateway = {
      list: async () => (await parent.list()).filter((tool) => tool.name !== "file_write"),
      invoke: (call, signal) => parent.invoke(call, signal),
    };
    const looking = setup(model, { agents: [fixer], parentTools: readOnly });
    expect((await looking.invoke("subagent", { agent: "fixer", task: "fix it" })).isError).toBe(
      true,
    );
    expect(views).toEqual([]);
  });
});

describe("subagent helpers", () => {
  it("say which calls work apart from the workspace", () => {
    const agents = [
      { name: "fixer", description: "", tools: undefined, body: "", source: "p", writable: true },
      { name: "reader", description: "", tools: undefined, body: "", source: "p" },
    ];
    const call = (name: string, args: Record<string, unknown> = {}) =>
      ({ id: "x", name, arguments: args }) as ToolCall;
    expect(runsApart(call("delegate"), agents)).toBe(true);
    expect(runsApart(call("subagent", { agent: "fixer" }), agents)).toBe(true);
    expect(runsApart(call("subagent", { agent: "reader" }), agents)).toBe(false);
    expect(runsApart(call("file_write"), agents)).toBe(false);
  });

  it("keep the number at once between 1 and 8", () => {
    expect(subagentLimit(undefined)).toBe(3);
    expect(subagentLimit("6")).toBe(6);
    expect(subagentLimit(20)).toBe(8);
    expect(subagentLimit(0, 2)).toBe(2);
    expect(subagentLimit("abc", 5)).toBe(5);
  });
});
