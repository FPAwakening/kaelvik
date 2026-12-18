/**
 * A real git smart-HTTP host for tests: every request is answered by the
 * `git http-backend` CGI against bare repositories in one directory, so a
 * push through it is the genuine git protocol, not a mock. The server
 * requires one bearer-equivalent basic credential and records what it saw.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

/**
 * The `git http-backend` wrapper hangs on Windows because git.exe stays around
 * holding the pipes; the backend binary itself exits cleanly when done.
 */
const backend = () => {
  try {
    const execPath = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
    const exe = join(
      execPath,
      process.platform === "win32" ? "git-http-backend.exe" : "git-http-backend",
    );
    if (existsSync(exe)) return exe;
  } catch {
    // fall through to the wrapper
  }
  return undefined;
};

export async function startGitHttpHost(root, { token = "" } = {}) {
  const seen = { auths: [] };
  const binary = backend();
  const command = binary ?? "git";
  const args = binary === undefined ? ["http-backend"] : [];
  const server = createServer((req, res) => {
    const auth = String(req.headers.authorization ?? "");
    seen.auths.push(auth);
    if (
      token !== "" &&
      auth.toLowerCase() !==
        `basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`.toLowerCase()
    ) {
      res.writeHead(401, { "content-type": "text/plain" });
      res.end("unauthorized");
      return;
    }
    const [pathInfo, query = ""] = String(req.url ?? "").split("?", 2);
    const child = spawn(command, args, {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: pathInfo,
        QUERY_STRING: query,
        REQUEST_METHOD: req.method ?? "GET",
        CONTENT_TYPE: String(req.headers["content-type"] ?? ""),
        REMOTE_USER: "test",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    req.pipe(child.stdin);
    const chunks = [];
    let stderr = "";
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.stderr.on("data", (chunk) => {
      stderr = `${stderr}${chunk}`.slice(-500);
    });
    child.on("close", () => {
      const raw = Buffer.concat(chunks);
      const split = raw.indexOf("\r\n\r\n");
      if (split === -1) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(`bad cgi response: ${stderr}`);
        return;
      }
      const headers = {};
      for (const line of raw.subarray(0, split).toString("latin1").split("\r\n")) {
        const at = line.indexOf(":");
        if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
      }
      res.writeHead(Number(headers.status?.split(" ")[0] ?? 200), headers);
      res.end(raw.subarray(split + 4));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  return {
    port,
    seen,
    baseUrl: `http://127.0.0.1:${port}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
