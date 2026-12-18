import { execFileSync, spawn } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SignedBundle } from "@kaelvik/protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error plain javascript fixture
import { startGitHttpHost } from "../testlib/git-http-host.mjs";

const DRIVER = join(__dirname, "..", "dist", "submission-driver.js");
const CORE = join(
  __dirname,
  "..",
  "..",
  "..",
  "target",
  "debug",
  process.platform === "win32" ? "kaelvik-core.exe" : "kaelvik-core",
);

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const policyKey = Buffer.from(publicKey.export({ format: "jwk" }).x ?? "", "base64url").toString(
  "hex",
);

function bundleFor(repo: string, extra: Record<string, unknown> = {}): SignedBundle {
  const bundle = JSON.stringify({
    version: 1,
    org: "test",
    issuedAt: 1,
    expiresAt: Number.MAX_SAFE_INTEGER,
    procedures: [],
    repository: repo,
    project: { key: repo, name: repo, role: "developer" },
    ...extra,
  });
  return { bundle, signature: sign(null, Buffer.from(bundle, "utf8"), privateKey).toString("hex") };
}

interface Line {
  type: string;
  ok?: boolean;
  error?: string;
  commit?: string;
  checks?: string[];
  url?: string;
}

/** Runs the driver child against a spec; resolves with every line it printed. */
function drive(spec: Record<string, unknown>, dir: string): Promise<Line[]> {
  const specFile = join(dir, "spec.json");
  writeFileSync(specFile, JSON.stringify(spec));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DRIVER, specFile], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines: Line[] = [];
    let text = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const parts = text.split("\n");
      text = parts.pop() ?? "";
      for (const part of parts) {
        if (part.trim() !== "") lines.push(JSON.parse(part) as Line);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2000);
    });
    child.on("error", reject);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`driver timed out; lines so far: ${JSON.stringify(lines)} ${stderr}`));
    }, 60_000);
    child.on("close", () => {
      clearTimeout(timer);
      resolve(lines);
    });
    // Answer every brokered request with a refusal: verification must never need one.
    child.stdin.write(`${JSON.stringify({ error: "test answers nothing" })}\n`);
  });
}

/** Runs the driver in push mode, answering its brokered requests in order. */
function drivePush(
  spec: Record<string, unknown>,
  dir: string,
  answers: Record<string, unknown>[],
): Promise<Line[]> {
  const specFile = join(dir, "push-spec.json");
  writeFileSync(specFile, JSON.stringify(spec));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DRIVER, specFile], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines: Line[] = [];
    let text = "";
    let stderr = "";
    const answerable = [...answers];
    child.stdout.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      const parts = text.split("\n");
      text = parts.pop() ?? "";
      for (const part of parts) {
        if (part.trim() === "") continue;
        const line = JSON.parse(part) as Line;
        lines.push(line);
        // Each brokered question is answered as it is asked, in the order they come:
        // written before the question, the line would be read with nobody waiting for it.
        if (
          (line.type === "credential_request" || line.type === "pr_request") &&
          answerable.length > 0
        ) {
          child.stdin.write(`${JSON.stringify(answerable.shift())}\n`);
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2000);
    });
    child.on("error", reject);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`push driver timed out; lines so far: ${JSON.stringify(lines)} ${stderr}`));
    }, 90_000);
    child.on("close", () => {
      clearTimeout(timer);
      resolve(lines);
    });
  });
}

const git = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  }).trim();

describe("submission driver", () => {
  let work: string;
  let workspace: string;
  let baseCommit = "";
  let seedPath = "";
  const seedDir = () => seedPath;

  const spec = (overrides: Record<string, unknown> = {}) => ({
    mode: "verify",
    workspace,
    binary: CORE,
    auditLog: join(work, "audit.log"),
    policyKey,
    bundle: bundleFor("acme/widgets"),
    gitHost: { host: "git.example", baseUrl: "https://git.example/" },
    actor: "dev",
    repo: "acme/widgets",
    branch: "kaelvik/task-1",
    base: "main",
    baseCommit,
    title: "Kaelvik runner task task-1",
    body: "task body",
    ...overrides,
  });

  beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), "kaelvik-driver-"));
    // A bare "remote" and a workspace cloned from it, re-pointed at the host address.
    const seed = join(work, "seed");
    seedPath = seed;
    mkdirSync(seed, { recursive: true });
    git(seed, ["init", "-b", "main"]);
    git(seed, ["config", "user.email", "test@example.com"]);
    git(seed, ["config", "user.name", "Test"]);
    writeFileSync(join(seed, "README.md"), "base\n");
    git(seed, ["add", "."]);
    git(seed, ["commit", "-m", "base"]);
    baseCommit = git(seed, ["rev-parse", "HEAD"]);

    workspace = join(work, "workspace");
    git(work, ["clone", seed, workspace]);
    git(workspace, ["remote", "set-url", "origin", "https://git.example/acme/widgets.git"]);
    // The task branch with one runner commit on top of the pinned base.
    git(workspace, ["checkout", "-b", "kaelvik/task-1"]);
    writeFileSync(join(workspace, "feature.txt"), "work\n");
    git(workspace, ["add", "."]);
    git(workspace, ["commit", "-m", "runner work"], {
      GIT_AUTHOR_NAME: "dev",
      GIT_AUTHOR_EMAIL: "kaelvik-runner@kaelvik.invalid",
      GIT_COMMITTER_NAME: "kaelvik-runner",
      GIT_COMMITTER_EMAIL: "kaelvik-runner@kaelvik.invalid",
    });
  }, 30000);
  afterAll(() => {
    rmSync(work, { recursive: true, force: true, maxRetries: 4 });
  });

  it("verify mode confirms a sound workspace and reports the passed checks", {
    timeout: 90000,
  }, async () => {
    const lines = await drive(spec(), work);
    const verify = lines.find((line) => line.type === "verify");
    expect(verify?.ok).toBe(true);
    expect(verify?.commit).toBe(git(workspace, ["rev-parse", "HEAD"]));
    expect(verify?.checks).toContain("credential scan");
    const result = lines.find((line) => line.type === "result");
    expect(result?.ok).toBe(true);
    // verify mode never asks for anything
    expect(lines.some((line) => line.type === "credential_request")).toBe(false);
  });

  it("never requests a credential for a missing or stale approval", {
    timeout: 90000,
  }, async () => {
    for (const expectedCommit of [undefined, "0".repeat(40)]) {
      const lines = await drivePush(spec({ mode: "push", expectedCommit }), work, [
        { error: "unexpected request" },
      ]);
      expect(lines.some((line) => line.type === "credential_request")).toBe(false);
      expect(lines.find((line) => line.type === "result")).toMatchObject({
        ok: false,
        error: expect.stringContaining("approved commit"),
      });
    }
  });

  it("refuses when the core pins a different commit during the push precheck", {
    timeout: 90000,
  }, async () => {
    git(workspace, ["config", "user.name", "kaelvik-runner"]);
    git(workspace, ["config", "user.email", "runner@example.com"]);
    const expectedCommit = git(workspace, ["rev-parse", "HEAD"]);
    const lines = await drivePush(
      spec({ mode: "push", session: "new-stamp", expectedCommit }),
      work,
      [{ error: "unexpected request" }],
    );
    expect(git(workspace, ["rev-parse", "HEAD"])).not.toBe(expectedCommit);
    expect(lines.some((line) => line.type === "credential_request")).toBe(false);
    expect(lines.find((line) => line.type === "result")).toMatchObject({
      ok: false,
      error: expect.stringContaining("approved target"),
    });
  });

  it("refuses a commit not written by the runner identity", { timeout: 90000 }, async () => {
    writeFileSync(join(workspace, "sneaky.txt"), "x\n");
    git(workspace, ["add", "."]);
    git(workspace, ["commit", "-m", "someone else"], {
      GIT_AUTHOR_NAME: "Mallory",
      GIT_AUTHOR_EMAIL: "mallory@example.com",
      GIT_COMMITTER_NAME: "Mallory",
      GIT_COMMITTER_EMAIL: "mallory@example.com",
    });
    const lines = await drive(spec(), work);
    const verify = lines.find((line) => line.type === "verify");
    expect(verify?.ok).toBe(false);
    expect(verify?.error).toContain("runner identity");
    // undo the foreign commit for the next case
    git(workspace, ["reset", "--hard", "HEAD~1"]);
  });

  it("refuses when the pinned base is not behind HEAD", { timeout: 90000 }, async () => {
    const lines = await drive(spec({ baseCommit: "0".repeat(40) }), work);
    const verify = lines.find((line) => line.type === "verify");
    expect(verify?.ok).toBe(false);
    expect(verify?.error).toContain("drifted");
  });

  it("refuses on the wrong branch", { timeout: 90000 }, async () => {
    const lines = await drive(spec({ branch: "kaelvik/other-task" }), work);
    const verify = lines.find((line) => line.type === "verify");
    expect(verify?.ok).toBe(false);
    expect(verify?.error).toContain("not kaelvik/other-task");
  });

  it("refuses when there is nothing new to submit", { timeout: 90000 }, async () => {
    git(workspace, ["reset", "--hard", baseCommit]);
    const lines = await drive(spec(), work);
    const verify = lines.find((line) => line.type === "verify");
    expect(verify?.ok).toBe(false);
    expect(verify?.error).toContain("nothing new");
  });

  it("refuses a dirty tracked workspace", { timeout: 90000 }, async () => {
    writeFileSync(join(workspace, "feature.txt"), "work\n");
    git(workspace, ["add", "."]);
    git(workspace, ["commit", "-m", "runner work"], {
      GIT_AUTHOR_NAME: "dev",
      GIT_AUTHOR_EMAIL: "kaelvik-runner@kaelvik.invalid",
      GIT_COMMITTER_NAME: "kaelvik-runner",
      GIT_COMMITTER_EMAIL: "kaelvik-runner@kaelvik.invalid",
    });
    // A modification the agent left uncommitted: nothing like it may be submitted.
    writeFileSync(join(workspace, "feature.txt"), "work\nunsaved\n");
    const lines = await drive(spec(), work);
    const verify = lines.find((line) => line.type === "verify");
    expect(verify?.ok).toBe(false);
    expect(verify?.error).toContain("not clean");
    git(workspace, ["reset", "--hard", baseCommit]);
  });

  it("refuses a commit whose diff scans as a credential", { timeout: 90000 }, async () => {
    writeFileSync(join(workspace, "config.txt"), "aws_key = AKIAIOSFODNN7EXAMPLE\n");
    git(workspace, ["add", "."]);
    git(workspace, ["commit", "-m", "runner work"], {
      GIT_AUTHOR_NAME: "dev",
      GIT_AUTHOR_EMAIL: "kaelvik-runner@kaelvik.invalid",
      GIT_COMMITTER_NAME: "kaelvik-runner",
      GIT_COMMITTER_EMAIL: "kaelvik-runner@kaelvik.invalid",
    });
    const lines = await drive(spec(), work);
    const verify = lines.find((line) => line.type === "verify");
    expect(verify?.ok).toBe(false);
    expect(verify?.error).toContain("credentials");
    // the finding names the file and line, never the value
    expect(verify?.error).toContain("config.txt");
    expect(verify?.error).not.toContain("AKIAIOSFODNN7EXAMPLE");
    git(workspace, ["reset", "--hard", baseCommit]);
  });

  it("refuses when an organization gate fails", { timeout: 90000 }, async () => {
    writeFileSync(join(workspace, "feature.txt"), "work\n");
    git(workspace, ["add", "."]);
    git(workspace, ["commit", "-m", "runner work"], {
      GIT_AUTHOR_NAME: "dev",
      GIT_AUTHOR_EMAIL: "kaelvik-runner@kaelvik.invalid",
      GIT_COMMITTER_NAME: "kaelvik-runner",
      GIT_COMMITTER_EMAIL: "kaelvik-runner@kaelvik.invalid",
    });
    const gated = bundleFor("acme/widgets", {
      gates: [{ title: "unit tests", command: "git rev-parse --verify definitely-not-a-ref" }],
    });
    const lines = await drive(spec({ bundle: gated }), work);
    const verify = lines.find((line) => line.type === "verify");
    expect(verify?.ok).toBe(false);
    expect(verify?.error).toContain("unit tests");
    git(workspace, ["reset", "--hard", baseCommit]);
  });

  it("push mode really pushes over git smart HTTP with the brokered credential", {
    timeout: 120000,
  }, async () => {
    // A bare repository served by a real git http-backend, requiring one credential.
    const hostRoot = join(work, "htdocs");
    mkdirSync(join(hostRoot, "acme"), { recursive: true });
    git(work, ["clone", "--bare", seedDir(), join(hostRoot, "acme", "widgets.git")]);
    const bare = join(hostRoot, "acme", "widgets.git");
    git(bare, ["config", "http.receivepack", "true"]);
    git(bare, ["update-server-info"]);
    const host = await startGitHttpHost(hostRoot, { token: "secret-token" });
    try {
      // A workspace of its own, pointing at the http remote the core will push to.
      const pushed = join(work, "push-workspace");
      git(work, ["clone", seedDir(), pushed]);
      git(pushed, ["remote", "set-url", "origin", `${host.baseUrl}acme/widgets.git`]);
      git(pushed, ["checkout", "-b", "kaelvik/task-9"]);
      writeFileSync(join(pushed, "shipped.txt"), "over http\n");
      git(pushed, ["add", "."]);
      git(pushed, ["commit", "-m", "runner work"], {
        GIT_AUTHOR_NAME: "dev",
        GIT_AUTHOR_EMAIL: "kaelvik-runner@kaelvik.invalid",
        GIT_COMMITTER_NAME: "kaelvik-runner",
        GIT_COMMITTER_EMAIL: "kaelvik-runner@kaelvik.invalid",
      });
      const commit = git(pushed, ["rev-parse", "HEAD"]);

      // The network layer is opened for this test: it is exercised by the
      // netproxy and linux namespace tests, while this one is about the push.
      // Under real enforcement a loopback host is unreachable from the command
      // namespace by design, and curl does not proxy loopback either way.
      const lines = await drivePush(
        spec({
          mode: "push",
          expectedCommit: commit,
          workspace: pushed,
          branch: "kaelvik/task-9",
          bundle: bundleFor("acme/widgets", { network: { mode: "open", allow: [] } }),
          gitHost: { host: `127.0.0.1:${host.port}`, baseUrl: host.baseUrl },
        }),
        work,
        [{ token: "secret-token" }, { url: "http://test/acme/widgets/pull/3" }],
      );
      const result = lines.find((line) => line.type === "result");
      expect(result?.ok, JSON.stringify(lines)).toBe(true);
      expect(result?.url).toBe("http://test/acme/widgets/pull/3");
      // the exact approved commit is what the remote branch names now
      expect(git(bare, ["rev-parse", "refs/heads/kaelvik/task-9"])).toBe(commit);
      // and the one credential the broker handed out is what the host saw
      // git writes the scheme lowercase in the extraheader; HTTP authentication schemes are case-insensitive.
      const wanted = `basic ${Buffer.from("x-access-token:secret-token").toString("base64")}`;
      expect(host.seen.auths).toContain(wanted);
      expect(host.seen.auths.every((auth: string) => auth === wanted)).toBe(true);
    } finally {
      await host.close();
    }
  });
});
