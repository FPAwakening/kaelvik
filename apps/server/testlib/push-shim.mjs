// Test double for the submission driver's push mode: speaks the broker protocol
// exactly — a passing verify, then a credential request, a pull-request request
// and a result — without any core, so worker orchestration tests can drive the
// push phase deterministically. Reads the spec file for the branch names only.
import { readFileSync } from "node:fs";

const spec = JSON.parse(readFileSync(process.argv[2], "utf8"));
const say = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);

say({
  type: "verify",
  ok: true,
  commit: spec.expectedCommit,
  branch: spec.branch,
  base: spec.base,
  checks: ["credential scan"],
});

const answers = [];
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  const parts = buffer.split("\n");
  buffer = parts.pop() ?? "";
  for (const part of parts) {
    if (part.trim() !== "") answers.push(JSON.parse(part));
  }
});

const next = () =>
  new Promise((resolve) => {
    const poll = setInterval(() => {
      if (answers.length > 0) {
        clearInterval(poll);
        resolve(answers.shift());
      }
    }, 20);
  });

const credential = (async () => {
  say({ type: "credential_request", commit: spec.expectedCommit });
  const token = await next();
  if (typeof token.error === "string") {
    say({ type: "result", ok: false, error: token.error });
    process.exit(0);
  }
  say({ type: "pr_request", commit: spec.expectedCommit });
  const opened = await next();
  if (typeof opened.error === "string") {
    say({ type: "result", ok: false, error: opened.error });
    process.exit(0);
  }
  say({ type: "result", ok: true, url: opened.url });
  process.exit(0);
})();
void credential;
