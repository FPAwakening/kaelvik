import { Redactor } from "@kaelvik/protocol";
import { describe, expect, it } from "vitest";
import { budgetFor, type MeetingDraft, type MeetingTask, roundKind, titleOf } from "../meetings.js";
import {
  type Catalog,
  complete,
  createMeeting,
  dispatch,
  receive,
  requestFor,
  settle,
  tasks,
  transition,
} from "./meeting-domain.js";

const catalog: Catalog = {
  main: "plan",
  childModel: "Inspect",
  writable: true,
  models: [
    { id: "plan", name: "Planner" },
    { id: "check", name: "Reviewer" },
  ],
};
const draft: MeetingDraft = {
  title: "多次退款",
  scene: "渠道重复回调",
  material: "只发给讨论席的材料",
  blind: true,
  budget: 12000,
  rounds: 3,
  host: "plan",
  seats: [
    { id: "dev", name: "工程", duty: "决定幂等键", output: "方案", model: "plan", locked: true },
    { id: "qa", name: "测试", duty: "找出误拦", output: "反例", model: "check", locked: false },
  ],
};
const mask = (text: string) => new Redactor({ scope: "full", restore: false }).mask(text).text;
const body = (m: ReturnType<typeof createMeeting>, seat: string) =>
  JSON.parse(requestFor(m, seat, catalog, mask).messages[0]?.content ?? "");
function proposals() {
  const m = createMeeting(draft);
  transition(m, { type: "round" }, catalog);
  receive(m, "qa", "check", '{"text":"允许多笔退款"}', catalog);
  receive(m, "dev", "plan", '{"text":"按订单去重"}', catalog);
  complete(m);
  return m;
}
const task = (id: string): MeetingTask => ({
  id,
  title: "核查",
  text: "核对退款流水",
  mode: "read",
  dependsOn: "",
  refs: [1],
  branch: false,
  status: "draft",
});

describe("meeting rounds", () => {
  it("routes each critique to a peer and each response to the questions about its proposal", () => {
    const m = createMeeting({
      ...draft,
      seats: [
        ...draft.seats,
        { id: "ops", name: "运维", duty: "运维", output: "监控", model: "plan", locked: false },
      ],
    });
    transition(m, { type: "round" }, catalog);
    for (const seat of m.seats) receive(m, seat.id, seat.model, "独立发言", catalog);
    complete(m);
    transition(m, { type: "round" }, catalog);
    const instruction = (seat: string) => requestFor(m, seat, catalog, mask).system;
    expect(instruction("dev")).toContain("Start with #2 ");
    expect(instruction("qa")).toContain("Start with #3 ");
    expect(instruction("ops")).toContain("Start with #1 ");
    receive(m, "dev", "plan", '{"text":"#2 确认一下\n#3 如何处理？","refs":["2","＃3"]}', catalog);
    receive(m, "qa", "check", "＃3 怎么排查？", catalog);
    receive(m, "ops", "plan", "#1 如何验证？", catalog);
    expect(m.speeches[3]?.refs).toEqual([2, 3]);
    expect(m.speeches[4]?.refs).toEqual([3]);
    complete(m);
    transition(m, { type: "round" }, catalog);
    expect(instruction("dev")).toContain("Reply to #6.");
    expect(instruction("qa")).toContain("Reply to #4.");
    expect(instruction("ops")).toContain("Reply to #4, #5.");
    expect(() => receive(m, "ops", "plan", "＃99 已确认", catalog)).toThrow();
  });

  it("alternates challenges and replies past the third round, each on the round before", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((round) => roundKind(round, 6))).toEqual([
      "proposal",
      "critique",
      "response",
      "critique",
      "response",
      "critique",
      "follow",
    ]);
    for (const rounds of [1, 7, 2.5]) expect(() => createMeeting({ ...draft, rounds })).toThrow();
    const m = createMeeting({ ...draft, rounds: 4 });
    const instruction = (seat: string) => requestFor(m, seat, catalog, mask).system;
    transition(m, { type: "round" }, catalog);
    receive(m, "dev", "plan", "按订单去重", catalog);
    receive(m, "qa", "check", "允许多笔退款", catalog);
    complete(m);
    transition(m, { type: "round" }, catalog);
    receive(m, "dev", "plan", "#2 怎么识别重复？", catalog);
    receive(m, "qa", "check", "#1 分次退款会被误拦", catalog);
    complete(m);
    transition(m, { type: "round" }, catalog);
    expect(instruction("dev")).toContain("Reply to #4.");
    expect(instruction("dev")).toContain("[retain]");
    receive(m, "dev", "plan", "#4 改用退款申请号。\n[revise: #4]", catalog);
    receive(m, "qa", "check", "#3 按流水号识别。\n[retain]", catalog);
    complete(m);
    transition(m, { type: "round" }, catalog);
    expect(instruction("dev")).toContain("Start with #6 ");
    expect(instruction("qa")).toContain("Start with #5 ");
    expect(instruction("qa")).not.toContain("[retain]");
    expect(() => receive(m, "qa", "check", "我同意", catalog)).toThrow();
    receive(m, "qa", "check", "#5 申请号会不会被渠道复用？", catalog);
    expect(m.speeches.at(-1)).toMatchObject({ round: 4, refs: [5] });
    expect(m.speeches.at(-1)?.stance).toBeUndefined();
  });

  it("scales the default limit with the rounds and keeps three rounds where they were", () => {
    expect([2, 3, 6].map((rounds) => budgetFor("", rounds))).toEqual([40000, 60000, 120000]);
    expect(budgetFor("摘录".repeat(400))).toBe(70000);
    expect(budgetFor("摘录".repeat(400), 3)).toBe(70000);
  });

  it("keeps valid minutes separate from a malformed task block and validates citations", () => {
    const m = proposals();
    transition(m, { type: "summary" }, catalog);
    const minutes = "## 纪要\n#1 需要补充分次退款的验收条件。";
    const submit = (body: string) => receive(m, "host", "plan", body, catalog);
    submit(
      `${minutes}\n\n\`\`\`json\n{"tasks":[{"title":"跟进","text":"补测试","refs":["#2"]}]}\n\`\`\``,
    );
    expect(m.summary).toBe(minutes);
    expect(m.tasks[0]).toMatchObject({ mode: "save", status: "draft", refs: [2] });
    submit(`${minutes}\n\`\`\`json\n{"tasks":[invalid]}\n\`\`\``);
    expect(m.summary).toBe(minutes);
    expect(m.tasks).toEqual([]);
    expect(() => submit("#99 未核实")).toThrow();
  });

  it("keeps locked seats, excludes materials from suggestions and requires an allowed model", () => {
    const m = createMeeting(draft);
    transition(m, { type: "recommend", draft, fill: false }, catalog);
    const request = body(m, "host");
    expect(request.material).toBeUndefined();
    expect(request.existing).toHaveLength(1);
    expect(request.available[1]).toEqual({ key: "m2", name: "Reviewer" });
    receive(
      m,
      "host",
      "plan",
      JSON.stringify({ seats: [{ name: "财务", duty: "核对退款", model: "missing" }] }),
      catalog,
    );
    complete(m);
    expect(m.seats[0]).toEqual(draft.seats[0]);
    expect(m.seats[1]).toMatchObject({ name: "财务", model: "" });
    expect(() => transition(m, { type: "round" }, catalog)).toThrow();
  });

  it("limits each prompt to prior public statements and notes for that seat", () => {
    const m = proposals();
    expect(m.speeches.map((s) => s.seat)).toEqual(["dev", "qa"]);
    transition(m, { type: "note", target: "qa", text: "考虑重发" }, catalog);
    transition(m, { type: "round" }, catalog);
    expect(body(m, "dev").notes).toEqual([]);
    expect(body(m, "qa").notes).toHaveLength(1);
    const before = body(m, "qa");
    expect(before.previous[0].model).toBeUndefined();
    expect(() => receive(m, "dev", "plan", '{"text":"我同意","refs":[1]}', catalog)).toThrow();
    expect(() => receive(m, "dev", "plan", '{"text":"#95 不存在","refs":[2]}', catalog)).toThrow();
    receive(m, "dev", "plan", '{"text":"#2 怎么识别？","refs":[2]}', catalog);
    expect(body(m, "qa")).toEqual(before);
    complete(m);
    transition(m, { type: "summary" }, catalog);
    expect(body(m, "host").notes).toEqual([]);
    expect(() => receive(m, "host", "plan", '{"summary":"#4 已核实"}', catalog)).toThrow();
    receive(
      m,
      "host",
      "plan",
      '{"summary":"#3 待核实","tasks":[{"title":"核实","text":"只查账","mode":"execute","accepted":true}]}',
      catalog,
    );
    expect(m.tasks[0]).toMatchObject({ mode: "save", status: "draft" });
    expect(m.tasks[0]?.accepted).toBeUndefined();
  });

  it("keeps completed work when a model is replaced or a seat is skipped", () => {
    const m = proposals();
    transition(m, { type: "round" }, catalog);
    transition(m, { type: "pause" }, catalog);
    expect(() =>
      transition(m, { type: "change", seat: "dev", model: "forbidden" }, catalog),
    ).toThrow();
    transition(m, { type: "change", seat: "dev", model: "check" }, catalog);
    transition(m, { type: "skip", seat: "qa" }, catalog);
    transition(m, { type: "retry" }, catalog);
    expect(m.pending).toEqual(["dev"]);
    expect(m.speeches[0]?.model).toBe("plan");
    expect(m.seats[0]?.model).toBe("check");
    expect(m.skipped).toEqual(["qa"]);
  });

  it("masks quoted credentials before serialization in discussions and supporting evidence", () => {
    const m = proposals();
    const value = "9271823618365";
    const secret = `password = "${value}"`;
    m.material = secret;
    m.speeches = m.speeches.map((s) => ({ ...s, text: secret }));
    transition(m, { type: "round" }, catalog);
    expect(JSON.stringify(body(m, "qa"))).not.toContain(value);
    m.tasks = [
      { ...task("a"), status: "done", accepted: true, result: secret },
      { ...task("b"), dependsOn: "a" },
    ];
    expect(dispatch(m, "b", catalog, mask).text).not.toContain(value);
  });
});

describe("changing position", () => {
  function thirdRound() {
    const m = proposals();
    transition(m, { type: "round" }, catalog);
    receive(m, "dev", "plan", "#2 怎么识别？ [revise: #2]", catalog);
    receive(m, "qa", "check", "#1 会误拦第二笔退款", catalog);
    complete(m);
    transition(m, { type: "round" }, catalog);
    return m;
  }
  const said = (m: ReturnType<typeof createMeeting>) => m.speeches.at(-1);

  it("asks for a reason to change only once a seat has a proposal of its own to change", () => {
    const m = proposals();
    transition(m, { type: "round" }, catalog);
    expect(requestFor(m, "dev", catalog, mask).system).not.toContain("[retain]");
    receive(m, "dev", "plan", "#2 怎么识别？ [revise: #2]", catalog);
    expect(said(m)?.stance).toBeUndefined();
    expect(said(m)?.text).toContain("[revise: #2]");
    const third = requestFor(thirdRound(), "dev", catalog, mask).system;
    expect(third).toContain("never because others agree");
    expect(third).toContain("[retain]");
  });

  it("records the stance with the statement named as its reason and keeps the line out of the text", () => {
    const m = thirdRound();
    receive(m, "dev", "plan", "改用退款申请号。\n\n**[revise: #4]**", catalog);
    expect(said(m)).toMatchObject({
      text: "改用退款申请号。",
      refs: [4],
      stance: { kind: "revise", basis: [4] },
    });
    const host = structuredClone(m);
    complete(host);
    transition(host, { type: "summary" }, catalog);
    expect(body(host, "host").previous.at(-1).stance).toEqual({ kind: "revise", basis: [4] });
  });

  it("does not accept a made-up, own or unheard reason, and does not reject the statement for it", () => {
    for (const [line, stance] of [
      ["[withdraw: #99]", { kind: "withdraw", basis: [] }],
      ["[revise: #3]", { kind: "revise", basis: [] }],
      ["[revise: user]", { kind: "revise", basis: [] }],
      ["[revise]", { kind: "revise", basis: [] }],
      ["【修改：#4】", { kind: "revise", basis: [4] }],
      ["[retain].", { kind: "retain", basis: [] }],
    ] as const) {
      const m = thirdRound();
      receive(m, "dev", "plan", `#4 说明了问题。\n${line}`, catalog);
      expect(said(m)?.stance, line).toEqual(stance);
    }
    const m = thirdRound();
    m.notes.push({ round: 3, target: "", text: "不能加中间件" });
    receive(m, "dev", "plan", "撤回方案。\n[withdraw: user]", catalog);
    expect(said(m)?.stance).toEqual({ kind: "withdraw", basis: [], user: true });
  });

  it("accepts a statement without the line and rejects one that is only the line", () => {
    const m = thirdRound();
    receive(m, "dev", "plan", "#4 我保留方案", catalog);
    expect(said(m)?.stance).toBeUndefined();
    expect(() => receive(m, "qa", "check", "[retain]", catalog)).toThrow();
  });
});

describe("findings beside the minutes", () => {
  const conclude = (block: object | string) => {
    const m = proposals();
    transition(m, { type: "summary" }, catalog);
    const json = typeof block === "string" ? block : JSON.stringify(block);
    receive(m, "host", "plan", `按申请号去重 #1\n\n\`\`\`json\n${json}\n\`\`\``, catalog);
    return m;
  };
  const dispute = {
    topic: "幂等键",
    positions: [
      { view: "订单号", refs: ["#1"] },
      { view: "申请号", refs: [2] },
    ],
    settle: "回放一次分次退款",
  };

  it("keeps disagreements between seats and minority views that point at real statements", () => {
    const m = conclude({
      conclusion: "先按申请号",
      disputes: [
        dispute,
        {
          ...dispute,
          topic: "同一席的两句话",
          positions: [dispute.positions[0], { view: "x", refs: [1] }],
        },
        {
          ...dispute,
          topic: "没有出处",
          positions: [dispute.positions[0], { view: "x", refs: [77] }],
        },
        null,
      ],
      minority: [{ view: "暂不改动", reason: "风险未评估", refs: [2] }, { view: "无出处" }],
      overturn: "渠道不返回申请号",
      tasks: [{ title: "跟进", text: "补测试", refs: [2] }],
    });
    expect(m.summary).toBe("按申请号去重 #1");
    expect(m.tasks).toHaveLength(1);
    expect(m.findings).toEqual({
      conclusion: "先按申请号",
      disputes: [
        {
          topic: "幂等键",
          positions: [
            { view: "订单号", refs: [1] },
            { view: "申请号", refs: [2] },
          ],
          settle: "回放一次分次退款",
        },
      ],
      minority: [{ view: "暂不改动", reason: "风险未评估", refs: [2] }],
      overturn: "渠道不返回申请号",
      dropped: 3,
    });
  });

  it("keeps the minutes when the block is broken, old or of the wrong shape", () => {
    expect(conclude('{"disputes":[oops]}')).toMatchObject({ summary: "按申请号去重 #1" });
    expect(conclude('{"disputes":[oops]}').findings).toBeUndefined();
    expect(conclude({ tasks: [] }).findings).toBeUndefined();
    expect(conclude({ tasks: [], disputes: "none", minority: 3 }).findings).toEqual({
      conclusion: "",
      disputes: [],
      minority: [],
      overturn: "",
      dropped: 0,
    });
  });

  it("throws the findings away with the minutes a late question supersedes", () => {
    const m = conclude({ disputes: [dispute] });
    expect(m.findings?.disputes).toHaveLength(1);
    m.closing = true;
    m.status = "waiting";
    transition(
      m,
      { type: "interject", text: "再想想", quote: 0, target: "dev", immediate: false },
      catalog,
    );
    expect(m.findings).toBeUndefined();
  });
});

describe("meeting handoff", () => {
  it("rejects cycles, duplicate ids, forged results and repeated sends", () => {
    const m = proposals();
    const a = task("a");
    const b = { ...task("b"), dependsOn: "a" };
    expect(() => tasks(m, [a, a])).toThrow();
    expect(() => tasks(m, [{ ...a, dependsOn: "b" }, b])).toThrow();
    m.tasks = tasks(m, [{ ...a, status: "done", result: "fake", accepted: true }, b]);
    expect(m.tasks[0]).toEqual(a);
    expect(() => dispatch(m, "b", catalog, mask)).toThrow();
    const sent = dispatch(m, "a", catalog, mask);
    expect(sent.sessionId).toBe(m.tasks[0]?.sessionId);
    expect(sent.text).toContain("按订单去重");
    expect(sent.text).not.toContain("允许多笔退款");
    expect(() => dispatch(m, "a", catalog, mask)).toThrow();
    expect(() => tasks(m, [task("b")])).toThrow();
    expect(tasks(m, [{ ...a, mode: "execute" }, b])[0]?.mode).toBe("read");
  });

  it("requires an accepted prerequisite and rechecks write access and model selection before launch", () => {
    const m = proposals();
    m.status = "finished";
    const a: MeetingTask = { ...task("a"), status: "done", result: "已查证" };
    const b: MeetingTask = { ...task("b"), mode: "write", dependsOn: "a", branch: true };
    m.tasks = [a, b];
    expect(() => dispatch(m, "b", catalog, mask)).toThrow();
    transition(m, { type: "accept", task: "a" }, catalog);
    expect(() => dispatch(m, "b", { ...catalog, writable: false }, mask)).toThrow();
    m.tasks = tasks(m, [a, { ...b, mode: "plan", modelId: "check" }]);
    expect(() => dispatch(m, "b", { ...catalog, models: [] }, mask)).toThrow();
    const result = dispatch(m, "b", catalog, mask);
    expect(result).toMatchObject({ branch: true, modelId: "check", mode: "plan" });
    expect(result.text).toContain("已查证");
  });
});
describe("starting straight from a description", () => {
  const blank: MeetingDraft = { ...draft, title: "", seats: [], automatic: true };
  const suggest = (models: string[]) => {
    const m = createMeeting(blank);
    transition(m, { type: "recommend", draft: blank, fill: false, start: true }, catalog);
    const seats = models.map((model, i) => ({ name: `角色${i}`, duty: "核对", model }));
    receive(m, "host", "plan", JSON.stringify({ seats }), catalog);
    m.pending = [];
    settle(m, catalog);
    return m;
  };
  it("names a meeting after the first sentence of its description", () => {
    expect(titleOf("  退款怎么防重？\n还要支持分次退款")).toBe("退款怎么防重");
    expect(titleOf("Use v1.2 here. Then stop.")).toBe("Use v1.2 here");
    expect(titleOf("长".repeat(50))).toBe(`${"长".repeat(36)}…`);
    expect(titleOf("？")).toBe("？");
    expect(titleOf(" ")).toBe("");
  });
  it("opens the first round once every role has a model", () => {
    const m = suggest(["m1", "m2"]);
    expect(m).toMatchObject({ status: "running", phase: "round", round: 1, title: draft.scene });
    expect(m.pending).toHaveLength(2);
    expect(m.direct).toBeUndefined();
  });
  it("leaves the choice to the person when a role matches no available model", () => {
    const m = suggest(["m1", "m9"]);
    expect(m).toMatchObject({ status: "draft", phase: "idle", round: 0 });
    expect(m.error).toBeTruthy();
    expect(m.direct).toBeUndefined();
  });
  it("does not start by itself after the suggestion was stopped", () => {
    const m = createMeeting(blank);
    transition(m, { type: "recommend", draft: blank, fill: false, start: true }, catalog);
    transition(m, { type: "pause" }, catalog);
    expect(m.direct).toBeUndefined();
    transition(m, { type: "recommend", draft: blank, fill: false }, catalog);
    expect(m.direct).toBeUndefined();
  });
});
describe("automatic meetings", () => {
  const input = {
    type: "interject",
    text: "重试时换通知号",
    quote: 1,
    target: "dev",
    immediate: false,
  } as const;
  function post(m: ReturnType<typeof createMeeting>, seat: string, text: string) {
    receive(m, seat, "plan", text, catalog);
    m.pending = m.pending.filter((id) => id !== seat);
    m.revision++;
    settle(m, catalog);
  }
  it("runs bounded rounds and generates minutes once after the last seat", () => {
    const m = createMeeting({
      ...draft,
      automatic: true,
      seats: [
        ...draft.seats,
        { id: "ops", name: "运维", duty: "核对告警", output: "方案", model: "plan", locked: false },
      ],
    });
    transition(m, { type: "round" }, catalog);
    for (const text of [
      ["A", "B", "C"],
      ["#2", "＃3", "#1"],
      ["#6", "#4", "#5"],
    ]) {
      for (const [i, seat] of m.seats.entries()) post(m, seat.id, text[i] ?? "");
    }
    expect(m.speeches).toHaveLength(9);
    expect(m.phase).toBe("summary");
    post(m, "host", "会议纪要 #2");
    expect(m.status).toBe("finished");
    expect(() => transition(m, input, catalog)).toThrow();
  });
  it("merges paused questions, preserves seat ids and isolates interrupted output", () => {
    const m = proposals();
    m.revision = 6;
    transition(m, { type: "mode", automatic: true }, catalog);
    post(m, "qa", "#1 订单号不唯一");
    transition(m, { type: "pause" }, catalog);
    transition(m, input, catalog);
    m.revision++;
    transition(m, { ...input, text: "用退款申请号" }, catalog);
    m.revision++;
    expect(m.status).toBe("paused");
    expect(m.pending).toEqual(["dev"]);
    transition(m, { type: "retry" }, catalog);
    expect(m.phase).toBe("answer");
    expect(body(m, "dev").interventions.map((q: { replyNow: boolean }) => q.replyNow)).toEqual([
      true,
      true,
    ]);
    post(m, "dev", "按申请号");
    expect(m.phase).toBe("round");
    expect(m.pending).toEqual(["dev"]);
    expect(m.speeches.at(-1)).toMatchObject({ answers: [8, 9], id: 5 });
    expect(body(m, "dev").previous.map((s: { id: number }) => s.id)).toEqual([1, 2]);
    transition(m, { type: "mode", automatic: false }, catalog);
    post(m, "dev", "#2 可以分次退款");
    expect(m.status).toBe("waiting");
    expect(m.speeches.map((s) => s.id)).toEqual([1, 2, 3, 4, 5]);
    transition(m, { type: "mode", automatic: true }, catalog);
    expect(m.round).toBe(3);
  });
  it("ignores superseded minutes, handles a new question during an answer and never sends drafts", () => {
    const m = proposals();
    m.revision = 5;
    transition(m, { type: "summary" }, catalog);
    transition(m, { type: "compose", text: "仅限本地" }, catalog);
    expect(JSON.stringify(body(m, "host"))).not.toContain("仅限本地");
    post(m, "host", '{"summary":"旧纪要","tasks":[{"title":"旧任务","text":"旧要求"}]}');
    expect(m.status).toBe("waiting");
    transition(m, input, catalog);
    m.revision++;
    expect(m.summary).toBe("");
    expect(m.tasks).toHaveLength(0);
    transition(m, { ...input, immediate: true, target: "qa" }, catalog);
    m.revision++;
    expect(m.pending).toEqual(["dev"]);
    post(m, "dev", "答复");
    expect(m.pending).toEqual(["qa"]);
    post(m, "qa", "确认");
    expect(m.phase).toBe("summary");
    expect(body(m, "host").interventions).toHaveLength(2);
    post(m, "host", "新纪要");
    expect(m.status).toBe("finished");
    expect(m.summary).toBe("新纪要");
  });
  it("stops when an automatic round has no other proposal to challenge", () => {
    const m = createMeeting({ ...draft, automatic: true });
    transition(m, { type: "round" }, catalog);
    m.failures = [{ seat: "dev", reason: "timeout", draft: "" }];
    post(m, "qa", "防重");
    expect(m.status).toBe("paused");
    transition(m, { type: "skip", seat: "dev" }, catalog);
    expect(m.status).toBe("waiting");
    expect(m.round).toBe(1);
    expect(m.error).toBeTruthy();
  });
});
