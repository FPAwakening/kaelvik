import type { RunnerTask } from "@kaelvik/protocol";
import { describe, expect, it } from "vitest";
import { runnerDelay } from "./runner-status.js";

type Submission = NonNullable<RunnerTask["submission"]>;
const task: RunnerTask = {
  id: "run",
  repo: "acme/portal",
  creatorLogin: "test",
  status: "done",
  error: "",
  reason: "completed",
  changed: 1,
  inputTokens: 10,
  outputTokens: 5,
  createdAt: 1,
  startedAt: 2,
  finishedAt: 3,
};
const submit = { title: "", baseRequested: "main" };
const runWith = (
  status: Submission["status"],
  ciState: Submission["ciState"] = "",
): RunnerTask => ({
  ...task,
  submit,
  submission: {
    status,
    ciState,
    ciDetail: "",
    error: "",
    url: "https://example.invalid/reviews/1",
  },
});

describe("runner refresh", () => {
  it("follows execution through the gap before the submission worker starts", () => {
    expect(runnerDelay([{ ...task, status: "running" }])).toBe(3000);
    expect(runnerDelay([{ ...task, submit }])).toBe(3000);
    for (const phase of ["checking", "awaiting_approval", "approved", "pushing"] as const) {
      expect(runnerDelay([runWith(phase)])).toBe(3000);
    }
  });

  it("waits for the first CI verdict and prioritizes foreground work over long waits", () => {
    expect(runnerDelay([runWith("opened")])).toBe(3000);
    expect(runnerDelay([runWith("opened", "pending")])).toBe(3000);
    expect(runnerDelay([runWith("opened", "failing")])).toBe(3000);
    expect(runnerDelay([runWith("opened", "unknown")])).toBe(30_000);
    expect(runnerDelay([runWith("opened", "fixing"), runWith("approved")])).toBe(3000);
  });

  it("stops on terminal results or when there is no review to watch", () => {
    expect(
      runnerDelay([
        task,
        { ...task, submit, status: "failed" },
        { ...task, submit, status: "cancelled" },
        runWith("denied"),
        runWith("expired"),
        runWith("failed"),
        runWith("opened", "passing"),
        runWith("opened", "given_up"),
        runWith("opened", "superseded"),
        {
          ...task,
          submission: { status: "opened", url: null, ciDetail: "", error: "", ciState: "" },
        },
      ]),
    ).toBeUndefined();
  });
});
