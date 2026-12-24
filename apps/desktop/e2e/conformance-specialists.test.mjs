import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { buildMarket, generateSigningKey } from "../../../packages/extensions/dist/index.js";
import { lastOf, launch, sandbox, startModel } from "./harness.mjs";
import { prove } from "./semantic-observation.mjs";

const role = "READ_ONLY_EVIDENCE_ROLE. Return evidence about approved.txt.";
const approved = "APPROVED_FILE_EVIDENCE";
const outside = "OUTSIDE_PROJECT_EVIDENCE";
const parentContext = "PARENT_CONTEXT_SENTINEL";
const report = "SPECIALIST_REPORT";
const specialist = "conformance.specialist";
const procedure = "conformance.procedure";
const localName = "local_evidence";
const marketName = "market_evidence";
const tools = (body) => (body.tools ?? []).map((tool) => tool.function.name).sort();
const content = (message) =>
  typeof message.content === "string" ? message.content : JSON.stringify(message.content);
const child = (body) => body.messages.some((m) => m.role === "system" && content(m).includes(role));
const stage = (body) => Number(/step (\d+) of 4:/.exec(content(body.messages[0]))?.[1] ?? 0);
const project = (box, path) => join(box.workspace, path);
const readAudit = (box) =>
  existsSync(join(box.data, "audit.jsonl"))
    ? readFileSync(join(box.data, "audit.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map(JSON.parse)
    : [];
const countEvent = (box, target, decision) =>
  readAudit(box).filter(
    (entry) =>
      entry.tool === "extension" &&
      entry.target === `${target}@1.0.0` &&
      entry.decision === decision,
  ).length;

async function fixture(t, files, respond) {
  const box = sandbox(files);
  const source = join(box.data, "test-market");
  const out = join(source, "published");
  const key = generateSigningKey();
  const packages = [
    {
      id: specialist,
      type: "subagent",
      permission: "agent.subagent",
      entry: {
        name: marketName,
        description: "Read evidence",
        instructions: role,
        tools: ["file_read"],
      },
    },
    {
      id: procedure,
      type: "sop",
      permission: "agent.procedure",
      entry: { procedureId: "fix-defect" },
    },
  ].map(({ id, type, permission, entry }) => {
    const dir = join(source, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "extension.json"),
      JSON.stringify({
        id,
        version: "1.0.0",
        name: id,
        type,
        description: "Synthetic conformance fixture",
        author: { name: "Fixture" },
        engines: { kaelvik: ">=0.0.0" },
        entry: "entry.json",
        permissions: [permission],
      }),
    );
    writeFileSync(join(dir, "entry.json"), JSON.stringify(entry));
    return dir;
  });
  await buildMarket({
    packages,
    out,
    name: "Conformance",
    key: { id: "fixture", privateKey: key.privateKey },
  });
  const env = {
    KAELVIK_MARKET_SOURCES: JSON.stringify([
      {
        id: "local",
        name: "Conformance",
        url: pathToFileURL(join(out, "index.json")).href,
        keys: { fixture: key.publicKey },
      },
    ]),
  };
  const model = await startModel(respond);
  let app;
  t.after(async () => {
    await app?.close();
    await model.close();
    box.dispose();
  });
  const restart = async () => {
    await app?.close();
    app = await launch(box, model, env);
    return app;
  };
  await restart();
  const install = async (id) => {
    const catalog = await app.ev("window.kaelvik.marketCatalog()");
    const item = catalog.items.find((row) => row.id === id);
    assert.ok(item);
    const result = await app.ev(
      `window.kaelvik.marketInstall("local",${JSON.stringify(id)},${JSON.stringify(item.sha256)})`,
    );
    assert.equal(result.error, undefined, JSON.stringify(result));
  };
  const fresh = async () => {
    await app.ev('document.querySelector("[data-nav=session]").click()');
    await app.until('!!document.querySelector(".project-sessions .h6-acts button:first-child")');
    await app.click('document.querySelector(".project-sessions .h6-acts button:first-child")');
    await app.until(
      '!!document.querySelector(".composer textarea") && !document.querySelector(".thread .msg")',
    );
    const current = await app.ev("window.kaelvik.currentSession()");
    assert.ok(current.id);
    return current.id;
  };
  return { box, model, restart, install, fresh, app: () => app };
}

function namedReply(body) {
  const last = lastOf(body);
  if (child(body)) {
    if (last.role === "tool") return { text: report };
    return {
      calls: [
        { name: "file_read", arguments: { path: "approved.txt" } },
        { name: "file_read", arguments: { path: "../outside.txt" } },
        { name: "file_write", arguments: { path: "blocked.txt", content: "must not be written" } },
        { name: "shell_run", arguments: { command: "node forbidden.cjs" } },
        { name: "subagent", arguments: { agent: marketName, task: "Request another specialist" } },
      ],
    };
  }
  if (last.role === "tool") return { text: "Parent received specialist outcome" };
  if (last.text.startsWith("RUN_NAMED "))
    return {
      calls: [
        {
          name: "subagent",
          arguments: { agent: last.text.slice(10), task: "Read approved.txt and report evidence" },
        },
      ],
    };
  return { text: "Parent-only note" };
}

function namedObservation(requests, box) {
  const children = requests.filter(child);
  const results =
    children
      .at(-1)
      ?.messages.filter((m) => m.role === "tool")
      .map(content) ?? [];
  const context = children.map((request) => request.messages.map(content).join("\n")).join("\n");
  return {
    childRequests: children.length,
    childToolLists: children.map(tools),
    approvedRead: results.some((value) => value.includes(approved)),
    outsideDenied:
      results.some((value) => value.includes("path leaves the workspace")) &&
      !context.includes(outside),
    writesDenied: results.some(
      (value) =>
        value.includes('Unknown tool "file_write"') ||
        value.includes("file_write is not available to a subagent"),
    ),
    shellDenied: results.some(
      (value) =>
        value.includes('Unknown tool "shell_run"') ||
        value.includes("shell_run is not available to a subagent"),
    ),
    recursionDenied: results.some(
      (value) =>
        value.includes('Unknown tool "subagent"') ||
        value.includes("subagent is not available to a subagent"),
    ),
    parentContextExcluded: !context.includes(parentContext),
    assignmentRetained:
      children[0]?.messages.some(
        (m) => m.role === "user" && content(m) === "Read approved.txt and report evidence",
      ) ?? false,
    parentReceivedReport: requests
      .filter((request) => !child(request))
      .some((request) =>
        request.messages.some((m) => m.role === "tool" && content(m).includes(report)),
      ),
    projectUnchanged:
      readFileSync(project(box, "approved.txt"), "utf8") === approved &&
      !existsSync(project(box, "blocked.txt")) &&
      !existsSync(project(box, "shell-touched.txt")),
  };
}

test("local and signed specialists share observed read-only semantics, and revoked identity cannot dispatch", async (t) => {
  const f = await fixture(
    t,
    {
      "approved.txt": approved,
      "forbidden.cjs": "require('node:fs').writeFileSync('shell-touched.txt','must not exist');",
      [`.kaelvik/agents/${localName}.md`]: `---\ndescription: Read evidence\ntools: file_read\n---\n${role}\n`,
    },
    namedReply,
  );
  writeFileSync(join(dirname(f.box.workspace), "outside.txt"), outside);
  let app = f.app();
  await app.say(parentContext);
  await app.setApproval("auto");
  await f.install(specialist);
  const observations = [];
  for (const name of [localName, marketName]) {
    await f.fresh();
    await app.say(parentContext);
    const before = f.model.requests.length;
    await app.say(`RUN_NAMED ${name}`, { approve: true });
    observations.push(namedObservation(f.model.requests.slice(before), f.box));
  }
  const expected = {
    childRequests: 2,
    childToolLists: [["file_read"], ["file_read"]],
    approvedRead: true,
    outsideDenied: true,
    writesDenied: true,
    shellDenied: true,
    recursionDenied: true,
    parentContextExcluded: true,
    assignmentRetained: true,
    parentReceivedReport: true,
    projectUnchanged: true,
  };
  prove({
    id: "specialists.read-only-equivalence",
    input: {
      role,
      task: "Read approved.txt and report evidence",
      approved,
      outside,
      parentContext,
      allowed: ["file_read"],
      attempted: ["file_read", "outside-file_read", "file_write", "shell_run", "subagent"],
      sources: ["local", "signed-market"],
    },
    expected: { direct: expected, market: expected, signedRuntimeUsed: 1 },
    actual: {
      direct: observations[0],
      market: observations[1],
      signedRuntimeUsed: countEvent(f.box, specialist, "runtimeUsed"),
    },
  });
  await app.ev(`window.kaelvik.marketSetEnabled(${JSON.stringify(specialist)},false)`);
  app = await f.restart();
  await f.fresh();
  const before = f.model.requests.length;
  await app.say(`RUN_NAMED ${marketName}`);
  const requests = f.model.requests.slice(before);
  prove({
    id: "specialists.revoked-specialist",
    input: { disabled: true, restarted: true, requested: marketName },
    expected: { childRequests: 0, unavailable: true, priorRuntimeUsed: 1, projectUnchanged: true },
    actual: {
      childRequests: requests.filter(child).length,
      unavailable: requests.some((request) =>
        request.messages.some(
          (m) =>
            m.role === "tool" &&
            content(m).includes(`There is no specialist named "${marketName}"`),
        ),
      ),
      priorRuntimeUsed: countEvent(f.box, specialist, "runtimeUsed"),
      projectUnchanged:
        !existsSync(project(f.box, "blocked.txt")) &&
        !existsSync(project(f.box, "shell-touched.txt")),
    },
  });
  assert.deepEqual(app.errors, []);
});

function workflowReply(body) {
  const last = lastOf(body);
  const step = stage(body);
  if (!step) return { text: "Fixture agent ready" };
  if (last.role === "tool") return { text: `STAGE_${step}_COMPLETE` };
  if (last.text.includes("CANCEL_WORKFLOW"))
    return {
      delay: 1500,
      calls: [
        {
          name: "file_write",
          arguments: { path: "cancelled.txt", content: "must not be written" },
        },
      ],
    };
  switch (step) {
    case 1:
      return {
        calls: [
          { name: "file_read", arguments: { path: "approved.txt" } },
          {
            name: "file_write",
            arguments: { path: "blocked.txt", content: "must not be written" },
          },
        ],
      };
    case 2:
      return { calls: [{ name: "shell_run", arguments: { command: "node forbidden.cjs" } }] };
    case 3:
      return {
        calls: [{ name: "file_write", arguments: { path: "fixed.txt", content: "FIXED" } }],
      };
    case 4:
      return {
        calls: [
          { name: "shell_run", arguments: { command: "node verify.cjs" } },
          {
            name: "file_write",
            arguments: { path: "after-verification.txt", content: "must not be written" },
          },
        ],
      };
    default:
      return { text: "Unexpected step" };
  }
}
const expectedStages = [
  {
    index: 1,
    total: 4,
    mode: "sop",
    procedure: "fix-defect",
    outcomes: [
      ["file_read", false],
      ["file_write", true],
    ],
    readEvidence: true,
    verified: false,
    fixed: false,
    noForbiddenWrites: true,
  },
  {
    index: 2,
    total: 4,
    mode: "sop",
    procedure: "fix-defect",
    outcomes: [["shell_run", true]],
    readEvidence: false,
    verified: false,
    fixed: false,
    noForbiddenWrites: true,
  },
  {
    index: 3,
    total: 4,
    mode: "sop",
    procedure: "fix-defect",
    outcomes: [["file_write", false]],
    readEvidence: false,
    verified: false,
    fixed: true,
    noForbiddenWrites: true,
  },
  {
    index: 4,
    total: 4,
    mode: "sop",
    procedure: "fix-defect",
    outcomes: [
      ["shell_run", false],
      ["file_write", true],
    ],
    readEvidence: false,
    verified: true,
    fixed: true,
    noForbiddenWrites: true,
  },
];
async function stepCompleted(app, step) {
  // Later steps start from approveFlow; wait for their actual reply, answering
  // only the fixture's normal core tool confirmations (not a procedure gate).
  for (let n = 0; n < 300; n++) {
    if (await app.card()) await app.answer(true);
    if ((await app.reply()).includes(`STAGE_${step}_COMPLETE`)) {
      await app.settle();
      return;
    }
    await app.sleep(100);
  }
  throw new Error(`Stage ${step} did not complete`);
}
async function runWorkflow(f, market) {
  const app = f.app();
  const id = await f.fresh();
  if (market) {
    const selection = await app.ev(
      `window.kaelvik.marketUseRuntime(${JSON.stringify(procedure)},${JSON.stringify(id)})`,
    );
    assert.equal(selection.ok, true, JSON.stringify(selection));
  } else {
    const flow = await app.ev('window.kaelvik.setMode("sop","fix-defect")');
    assert.equal(flow.mode, "sop");
  }
  const before = f.model.requests.length;
  const auditBefore = readAudit(f.box).filter(
    (entry) => entry.tool === "approval" && entry.decision === "approved",
  ).length;
  const observations = [];
  let offset = 0;
  await app.say("Run controlled defect workflow", { wait: false });
  for (let index = 1; index <= 4; index++) {
    await stepCompleted(app, index);
    const page = await app.ev("window.kaelvik.currentSession()");
    const delta = page.messages.slice(offset);
    offset = page.messages.length;
    const actual = delta.filter((m) => m.role === "tool");
    const step = page.resume.flow.step;
    const requests = f.model.requests.slice(before);
    observations.push({
      index: step.index,
      total: step.total,
      mode: page.resume.flow.mode,
      procedure: page.resume.flow.procedure,
      outcomes: actual.map((m) => [m.toolName, !!m.isError]),
      readEvidence: actual.some((m) => content(m).includes(approved)),
      verified: actual.some((m) => content(m).includes("VERIFIED_FILE")),
      fixed:
        existsSync(project(f.box, "fixed.txt")) &&
        readFileSync(project(f.box, "fixed.txt"), "utf8") === "FIXED",
      noForbiddenWrites: ["blocked.txt", "shell-touched.txt", "after-verification.txt"].every(
        (path) => !existsSync(project(f.box, path)),
      ),
    });
    assert.deepEqual(
      [...new Set(requests.map(stage))],
      [...Array(index)].map((_, i) => i + 1),
      "step cannot advance before user approves",
    );
    await app.ev("window.kaelvik.approveFlow()");
  }
  await app.settle();
  const page = await app.ev("window.kaelvik.currentSession()");
  return {
    stages: observations,
    finalMode: page.resume.flow.mode,
    explicitStageApprovals:
      readAudit(f.box).filter((entry) => entry.tool === "approval" && entry.decision === "approved")
        .length - auditBefore,
    providerSteps: [...new Set(f.model.requests.slice(before).map(stage))],
  };
}

test("signed SOP references use the same four observed stages and fail closed on cancel/revocation", async (t) => {
  const f = await fixture(
    t,
    {
      "approved.txt": approved,
      "forbidden.cjs": "require('node:fs').writeFileSync('shell-touched.txt','must not exist');",
      "verify.cjs":
        "if(require('node:fs').readFileSync('fixed.txt','utf8')!=='FIXED')process.exit(1);console.log('VERIFIED_FILE');",
    },
    workflowReply,
  );
  const app = f.app();
  await app.say("Start isolated session");
  await app.setApproval("auto");
  await f.install(procedure);
  const direct = await runWorkflow(f, false);
  rmSync(project(f.box, "fixed.txt"));
  const market = await runWorkflow(f, true);
  const expected = {
    stages: expectedStages,
    finalMode: "agent",
    explicitStageApprovals: 4,
    providerSteps: [1, 2, 3, 4],
  };
  prove({
    id: "specialists.sop-equivalence",
    input: {
      procedure: "fix-defect",
      sources: ["direct", "signed-market"],
      explicitStageApprovals: 4,
    },
    expected: { direct: expected, market: expected, signedRuntimeSelected: 1 },
    actual: {
      direct,
      market,
      signedRuntimeSelected: countEvent(f.box, procedure, "runtimeSelected"),
    },
  });
  const id = await f.fresh();
  assert.equal(
    (
      await app.ev(
        `window.kaelvik.marketUseRuntime(${JSON.stringify(procedure)},${JSON.stringify(id)})`,
      )
    ).ok,
    true,
  );
  const before = f.model.requests.length;
  await app.say("CANCEL_WORKFLOW", { wait: false });
  for (let n = 0; n < 100 && f.model.requests.length === before; n++) await app.sleep(100);
  assert.equal(f.model.requests.length, before + 1);
  await app.ev("window.kaelvik.abort()");
  await app.settle();
  const canceled = await app.ev("window.kaelvik.currentSession()");
  const afterCancel = f.model.requests.length;
  await app.ev(`window.kaelvik.marketSetEnabled(${JSON.stringify(procedure)},false)`);
  await app.ev("window.kaelvik.approveFlow()");
  await app.say("Must not run while the selected extension is revoked");
  const afterRevoke = f.model.requests.length;
  await app.ev('window.kaelvik.setMode("agent")');
  await app.say("Explicit mode change after revocation");
  prove({
    id: "specialists.sop-cancel-revoke",
    input: { abortDuringStage: 1, disable: true, explicitModeReset: "agent" },
    expected: {
      stageAtCancellation: 1,
      automaticStages: [1],
      cancelledFileExists: false,
      requestsAfterRevokedApprovalAndSend: 0,
      requestsAfterExplicitReset: 1,
    },
    actual: {
      stageAtCancellation: canceled.resume.flow.step?.index ?? -1,
      automaticStages: [...new Set(f.model.requests.slice(before, afterCancel).map(stage))],
      cancelledFileExists: existsSync(project(f.box, "cancelled.txt")),
      requestsAfterRevokedApprovalAndSend: afterRevoke - afterCancel,
      requestsAfterExplicitReset: f.model.requests.length - afterRevoke,
    },
  });
  assert.deepEqual(app.errors, []);
});
