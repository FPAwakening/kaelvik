import type { Procedure } from "@kaelvik/protocol";
import { describe, expect, it } from "vitest";
import {
  destinations,
  editable,
  gateProblem,
  networkProblem,
  problemWith,
  published,
  regexOk,
  starter,
} from "./policy-draft";

const procedure = (over: Partial<Procedure> = {}): Procedure => ({
  id: "fix",
  title: "Fix a defect",
  steps: [{ title: "Locate", tools: ["file_read"], prompt: "Find it." }],
  ...over,
});

describe("problemWith", () => {
  it("passes the starter procedures and an empty draft", () => {
    expect(problemWith(starter())).toBeUndefined();
    expect(problemWith([])).toBeUndefined();
  });
  it("refuses a missing title, a malformed id and a repeated id", () => {
    expect(problemWith([procedure({ title: "  " })])).toBeTypeOf("string");
    expect(problemWith([procedure({ id: "Fix It" })])).toBeTypeOf("string");
    expect(problemWith([procedure({ id: "-fix" })])).toBeTypeOf("string");
    expect(problemWith([procedure(), procedure({ title: "Another" })])).toContain("fix");
  });
  it("refuses a procedure with no steps, and a step with no title or no prompt", () => {
    expect(problemWith([procedure({ steps: [] })])).toBeTypeOf("string");
    expect(
      problemWith([procedure({ steps: [{ title: "", tools: [], prompt: "Find it." }] })]),
    ).toBeTypeOf("string");
    expect(
      problemWith([procedure({ steps: [{ title: "Locate", tools: [], prompt: " " }] })]),
    ).toBeTypeOf("string");
  });
});

describe("the network draft", () => {
  it("round-trips a published list through the editor", () => {
    const policy = { mode: "allowlist" as const, allow: ["pypi.org", "*.example.test:8443"] };
    expect(published(editable(policy))).toEqual(policy);
    expect(published(editable(undefined))).toBeUndefined();
  });
  it("reads one destination per line, trimmed, lower-cased, blanks dropped", () => {
    expect(destinations("  PyPI.org \n\n*.Example.test:8443\n   ")).toEqual([
      "pypi.org",
      "*.example.test:8443",
    ]);
  });
  it("keeps the list under open, where it still names internal hosts", () => {
    expect(published({ choice: "open", text: "git.intranet.test" })).toEqual({
      mode: "open",
      allow: ["git.intranet.test"],
    });
  });
  it("names the line that is not a host pattern, and checks nothing for the built-in list", () => {
    expect(networkProblem({ choice: "allowlist", text: "pypi.org\nhttp://bad/path" })).toContain(
      "http://bad/path",
    );
    expect(networkProblem({ choice: "allowlist", text: "pypi.org" })).toBeUndefined();
    expect(networkProblem({ choice: "builtin", text: "http://bad/path" })).toBeUndefined();
  });
});

describe("gateProblem and regexOk", () => {
  it("points at the first check without a name or a command", () => {
    expect(gateProblem([{ title: "tests", command: "pnpm test" }])).toBeUndefined();
    expect(
      gateProblem([
        { title: "tests", command: "pnpm test" },
        { title: "lint", command: "  " },
      ]),
    ).toContain("2");
  });
  it("tells a pattern that compiles from one that does not", () => {
    expect(regexOk("ACME-[0-9]+")).toBe(true);
    expect(regexOk("(unclosed")).toBe(false);
  });
});
