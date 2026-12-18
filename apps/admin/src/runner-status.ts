import type { RunnerTask } from "@kaelvik/protocol";

export function running(task: RunnerTask): boolean {
  return task.status === "pending" || task.status === "cloning" || task.status === "running";
}

export function runnerDelay(tasks: RunnerTask[]): number | undefined {
  let delay: number | undefined;
  for (const task of tasks) {
    if (running(task)) return 3000;
    const submission = task.submission;
    if (submission === undefined) {
      // The runner exits before the submission worker creates its first row.
      if (task.status === "done" && task.submit) return 3000;
      continue;
    }
    switch (submission.status) {
      case "checking":
      case "awaiting_approval":
      case "approved":
      case "pushing":
        return 3000;
      case "opened":
        if (!submission.url) break;
        switch (submission.ciState) {
          case "":
          case "pending":
          case "failing":
            return 3000;
          case "fixing":
          case "unknown":
            delay = 30_000;
        }
    }
  }
  return delay;
}
