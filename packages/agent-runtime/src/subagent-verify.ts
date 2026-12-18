import { existsSync } from "node:fs";
import { join } from "node:path";
import type {
  Verifier,
  VerifyCommandResult,
  VerifyProgress,
  VerifyReport,
  VerifyVerdict,
} from "@kaelvik/engine";
import type { SubagentTree } from "./subagent-trees.js";
import { rt } from "./text.js";
import {
  changedFiles,
  condense,
  createVerifier,
  effectiveVerify,
  loadProjectVerify,
  parseShellOutput,
  type VerifyRunner,
  type VerifySettings,
} from "./verify.js";

interface Exists {
  exists(path: string): boolean;
}

const DISK: Exists = { exists: (path) => existsSync(path) };

/**
 * The command that gives a subagent's worktree the dependencies the workspace
 * already has installed, or `undefined` when nothing is needed. A worktree has
 * no ignored files, so without this a JavaScript project's checks could not
 * run at all. Only where the lockfile sits at the subagent's own root: its
 * commands may write nowhere else. Offline and without install scripts, so it
 * takes packages from the local store only and runs nothing from them.
 */
export function dependencySetup(
  tree: Pick<SubagentTree, "workspace" | "root">,
  files: Exists = DISK,
): string | undefined {
  if (files.exists(join(tree.root, "node_modules"))) return undefined;
  if (!files.exists(join(tree.workspace, "node_modules"))) return undefined;
  if (files.exists(join(tree.root, "pnpm-lock.yaml"))) {
    return "pnpm install --frozen-lockfile --offline --ignore-scripts";
  }
  if (files.exists(join(tree.root, "package-lock.json"))) {
    return "npm ci --offline --ignore-scripts --no-audit --no-fund";
  }
  if (files.exists(join(tree.root, "yarn.lock"))) {
    return "yarn install --frozen-lockfile --offline --ignore-scripts";
  }
  return undefined;
}

export interface SubagentVerifierOptions {
  tree: Pick<SubagentTree, "workspace" | "root">;
  /** The subagent's own security core: its checks are confined, judged and audited there, labelled with its id. */
  runner: VerifyRunner;
  /** The person's settings, the same the conversation's own checks use. */
  settings: VerifySettings;
  record?: (command: string, decision: string, detail: string) => void;
  platform?: NodeJS.Platform;
  now?: () => number;
  files?: Exists;
}

/**
 * The verifier a writable subagent runs in its own worktree: the conversation's
 * verification settings, narrowed by the worktree's `.kaelvik/verify.json`
 * (whose commands still always ask), run through the subagent's own core. The
 * first check that has something to check installs dependencies first when the
 * worktree lacks them; if that fails the round is reported as unable to run,
 * never handed to the subagent as a code failure. `undefined` when the person
 * or the project turned verification off.
 */
export function createSubagentVerifier(options: SubagentVerifierOptions): Verifier | undefined {
  const project = loadProjectVerify(options.tree.root);
  const settings = effectiveVerify(options.settings, project);
  if (!settings.enabled) return undefined;
  const now = options.now ?? Date.now;
  const inner = createVerifier({
    root: options.tree.root,
    runner: options.runner,
    settings: options.settings,
    ...(project === undefined ? {} : { project }),
    ...(options.record === undefined ? {} : { record: options.record }),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  let prepared = false;
  return {
    maxRounds: inner.maxRounds,
    async *check(request): AsyncGenerator<VerifyProgress, VerifyVerdict, void> {
      if (!prepared && changedFiles(request.results).length > 0) {
        prepared = true;
        const command = dependencySetup(options.tree, options.files);
        if (command !== undefined) {
          yield { phase: "command_start", command, index: 0, total: 1 };
          const started = now();
          const outcome = await options.runner
            .invoke(
              {
                id: `verify-setup-${request.round}`,
                name: "shell_run",
                arguments: { command, timeout_seconds: settings.timeoutSeconds },
              },
              request.signal,
              { preapproved: settings.preapprove, verification: true },
            )
            .catch((error: unknown) => ({
              content: error instanceof Error ? error.message : String(error),
              isError: true,
            }));
          const parsed = parseShellOutput(outcome.content);
          const result: VerifyCommandResult = {
            command,
            kind: "build",
            status: outcome.isError
              ? "blocked"
              : parsed.timedOut
                ? "timeout"
                : parsed.exitCode === 0
                  ? "passed"
                  : "failed",
            ...(parsed.exitCode === undefined ? {} : { exitCode: parsed.exitCode }),
            ms: now() - started,
            output: condense(outcome.isError ? outcome.content : parsed.body, 4000),
          };
          options.record?.(command, result.status, `dependency setup, ${result.ms} ms`);
          yield { phase: "command_end", result, index: 0, total: 1 };
          if (result.status !== "passed") {
            const first = result.output.split("\n").find((line) => line.trim() !== "") ?? "";
            const report: VerifyReport = {
              status: "blocked",
              round: request.round,
              maxRounds: inner.maxRounds,
              commands: [result],
              final: true,
              note: rt("rt.subverify.noDeps", { detail: first.slice(0, 200) }),
            };
            return { status: "checked", report };
          }
        }
      }
      return yield* inner.check(request);
    },
  };
}
