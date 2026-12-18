/**
 * The model-free submission driver (ADR 0018): a small host that speaks the
 * security core's submission protocol on a frozen post-agent workspace. It
 * runs no model and no agent; it verifies what the manifest pins, drives
 * `git_submit` through the same scans and gates a desktop would, and brokers
 * the write credential and the pull request through the control plane over
 * line-delimited JSON on stdio. Nothing secret ever appears on its command
 * line or in its environment: the credential travels inside the broker only.
 *
 *   node submission-driver.js <spec file>
 *
 * Out, one JSON object per line:
 *   { type: "verify", ok, error?, commit?, branch?, base?, checks? }
 *   { type: "credential_request", commit }            — answer { token } or { error } on stdin
 *   { type: "pr_request", commit }                    — answer { url } or { error } on stdin
 *   { type: "result", ok, url?, error? }      — terminal, always exactly once
 */

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { CoreGateway } from "@kaelvik/agent-runtime";
import type { SignedBundle } from "@kaelvik/protocol";

interface Spec {
  mode: "verify" | "push";
  expectedCommit?: string;
  workspace: string;
  binary: string;
  auditLog: string;
  policyKey: string;
  bundle: SignedBundle;
  gitHost: { host: string; baseUrl?: string };
  actor: string;
  session?: string;
  repo: string;
  branch: string;
  base: string;
  baseCommit: string;
  title: string;
  body: string;
}

const say = (value: unknown) => {
  process.stdout.write(`${JSON.stringify(value)}\n`);
};

/** Answers to brokered requests arrive as one JSON object per line on stdin. */
const pending = { resolve: undefined as ((value: Record<string, unknown>) => void) | undefined };
createInterface({ input: process.stdin }).on("line", (line) => {
  try {
    const answer = JSON.parse(line) as Record<string, unknown>;
    pending.resolve?.(answer);
    pending.resolve = undefined;
  } catch {
    // Not JSON: ignore.
  }
});
function ask(question: Record<string, unknown>): Promise<Record<string, unknown>> {
  say(question);
  return new Promise((resolve) => {
    pending.resolve = resolve;
  });
}

function finish(result: { ok: boolean; url?: string; error?: string }): never {
  say({ type: "result", ...result });
  process.exit(result.ok ? 0 : 1);
}

async function main(): Promise<void> {
  const spec = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")) as Spec;
  const ac = new AbortController();

  // Shell verification commands the driver itself issues, auto-approved by exact
  // match; anything else the core asks about is refused — there is no person here.
  const verifications = new Set<string>();
  const captured: { checks?: string[]; commit?: string; error?: string } = {};
  const gateway = new CoreGateway({
    binary: spec.binary,
    workspace: spec.workspace,
    auditLog: spec.auditLog,
    policyKey: spec.policyKey,
    approve: (request) => {
      // An ask raised while outside content is fresh is never answered by a
      // broker: verification runs with no untrusted sources, so refuse it.
      if (request.untrusted !== undefined) return Promise.resolve(false);
      if (request.tool === "shell_run" && verifications.has(request.target))
        return Promise.resolve(true);
      if (request.tool === "git_submit") {
        const pin = request.submission;
        if (
          pin === undefined ||
          request.checks === undefined ||
          !/^[0-9a-f]{40}$/.test(pin.commit) ||
          pin.repo !== spec.repo ||
          pin.branch !== spec.branch ||
          pin.base !== spec.base ||
          (spec.mode === "push" && pin.commit !== spec.expectedCommit)
        ) {
          captured.error = "the checked submission does not match the approved target";
          return Promise.resolve({ approved: false, reason: captured.error });
        }
        captured.commit = pin.commit;
        captured.checks = request.checks;
        if (spec.mode === "push") return Promise.resolve(true);
        // Verify mode stops here: reaching the question means every scan and gate
        // passed. It is answered with a truthful refusal — verification only, no
        // submission was requested — which the core records in those words, and
        // the captured checks are what the caller reads as success.
        ac.abort();
        return Promise.resolve({
          approved: false,
          reason: "verification only; submission was not requested",
        });
      }
      return Promise.resolve(false);
    },
  });

  const fail = (error: string): never => {
    say({ type: "verify", ok: false, error });
    finish({ ok: false, error });
  };

  try {
    if (spec.mode === "push" && !/^[0-9a-f]{40}$/.test(spec.expectedCommit ?? "")) {
      fail("push requires the exact approved commit");
    }
    if (!/^[0-9a-f]{40}$/.test(spec.baseCommit)) fail("invalid base commit");
    await gateway.setActor(spec.actor);
    if (spec.session !== undefined) await gateway.setSubmitContext({ session: spec.session });
    await gateway.loadPolicy(spec.bundle);
    await gateway.setGitHost({
      host: spec.gitHost.host,
      ...(spec.gitHost.baseUrl === undefined ? {} : { baseUrl: spec.gitHost.baseUrl }),
      credential: async (repo) => {
        if (spec.mode !== "push" || repo !== spec.repo || captured.commit !== spec.expectedCommit) {
          throw new Error("no approved commit for this repository");
        }
        const answer = await ask({ type: "credential_request", commit: captured.commit });
        if (typeof answer.token === "string" && answer.token !== "") return answer.token;
        throw new Error(typeof answer.error === "string" ? answer.error : "no credential given");
      },
      openPullRequest: async (pushed) => {
        if (
          spec.mode !== "push" ||
          pushed.commit !== spec.expectedCommit ||
          pushed.repo !== spec.repo ||
          pushed.branch !== spec.branch ||
          pushed.base !== spec.base
        ) {
          throw new Error("the pushed submission does not match the approved target");
        }
        const answer = await ask({ type: "pr_request", commit: pushed.commit });
        if (typeof answer.url === "string" && answer.url !== "") return answer.url;
        throw new Error(
          typeof answer.error === "string" ? answer.error : "the pull request was not opened",
        );
      },
    });

    // Verification beyond what git_submit itself checks: the exact branch, the
    // pinned base commit behind HEAD with work after it, a clean tracked tree and
    // the runner committer identity on every commit in range.
    const shell = async (command: string): Promise<{ ok: boolean; out: string; raw: string }> => {
      verifications.add(command);
      const outcome = await gateway.invoke(
        {
          id: `verify-${verifications.size}`,
          name: "shell_run",
          arguments: { command, timeout: 30 },
        },
        ac.signal,
      );
      const text = outcome.content;
      const ok = text.startsWith("exit code 0\n");
      const out = text.split("\n").slice(1).join("\n").split("[stderr]")[0]?.trim() ?? "";
      return { ok, out, raw: text.slice(0, 240) };
    };

    const branch = await shell("git rev-parse --abbrev-ref HEAD");
    if (!branch.ok || branch.out !== spec.branch) {
      const hint = branch.raw.replace(/\s+/g, " ").slice(0, 160);
      fail(`the workspace is on ${branch.out || "no branch"}, not ${spec.branch} [${hint}]`);
    }
    const head = await shell("git rev-parse HEAD");
    if (!head.ok || !/^[0-9a-f]{40}$/.test(head.out)) fail("HEAD is not a recognizable commit");
    if (spec.mode === "push" && head.out !== spec.expectedCommit) {
      fail("HEAD changed after verification; the approved commit is no longer checked out");
    }
    if (!(await shell(`git merge-base --is-ancestor ${spec.baseCommit} HEAD`)).ok) {
      fail("the pinned base commit is not behind HEAD; the workspace drifted");
    }
    const count = await shell(`git rev-list --count ${spec.baseCommit}..HEAD`);
    if (!count.ok || Number(count.out) < 1) fail("there is nothing new to submit");
    const dirty = await shell("git status --porcelain --untracked-files=no");
    if (!dirty.ok || dirty.out !== "") fail("the tracked workspace is not clean");
    const committers = await shell(`git log --format=%cn ${spec.baseCommit}..HEAD`);
    if (
      !committers.ok ||
      committers.out === "" ||
      committers.out.split("\n").some((line) => line.trim() !== "kaelvik-runner")
    ) {
      fail("a commit in range was not committed by the runner identity");
    }

    const outcome = await gateway
      .invoke(
        {
          id: "submit",
          name: "git_submit",
          arguments: { title: spec.title, body: spec.body, base: spec.base },
        },
        ac.signal,
      )
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
    if (captured.error !== undefined) fail(captured.error);
    // The approval ticket pins the post-stamp commit the core actually scanned.
    if (spec.mode === "verify" && captured.commit !== undefined && captured.checks !== undefined) {
      say({
        type: "verify",
        ok: true,
        commit: captured.commit,
        branch: spec.branch,
        base: spec.base,
        checks: captured.checks,
      });
      finish({ ok: true });
    }
    if ("error" in outcome) {
      const message =
        outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
      fail(message.slice(0, 300));
    }
    const completed = outcome as {
      value: { isError: boolean; content: string; details?: unknown };
    };
    if (completed.value.isError) {
      fail(completed.value.content.slice(0, 300));
    }
    const submitted = (completed.value.details as { submitted?: { url?: string } } | undefined)
      ?.submitted;
    if (!submitted?.url) return fail("the submission did not return a review URL");
    finish({ ok: true, url: submitted.url });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    say({ type: "verify", ok: false, error: message.slice(0, 300) });
    finish({ ok: false, error: message.slice(0, 300) });
  } finally {
    void gateway.close().catch(() => undefined);
  }
}

void main();
