import { describe, expect, it } from "vitest";
import { GiteaHost } from "./gitea-app.js";

const HEAD = "f".repeat(40);
const BASE = "9".repeat(40);
const pr = (author = "kaelvik-service") => ({
  number: 7,
  html_url: "https://gitea.example/acme/app/pulls/7",
  title: "Add x",
  state: "open",
  head: { sha: HEAD, ref: "feature/x" },
  base: { sha: BASE, ref: "main" },
  user: { login: author },
});

interface Seen {
  method: string;
  url: string;
  auth: string;
  body: unknown;
}

/** A fetch scripted by path: answers lookup or a recorded default, everything is seen. */
function scripted(answers: Record<string, { status: number; body: unknown }>) {
  const seen: Seen[] = [];
  const fetcher = async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    const path = url.replace("https://gitea.example/api/v1", "");
    const key = `${init?.method ?? "GET"} ${path}`;
    seen.push({
      method: init?.method ?? "GET",
      url: path,
      auth: String((init?.headers as Record<string, string>)?.authorization ?? ""),
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    });
    const answer = answers[key] ?? answers[path];
    if (answer === undefined) {
      return new Response(JSON.stringify({ message: `unscripted: ${key}` }), { status: 404 });
    }
    const text = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
    return new Response(text, { status: answer.status });
  };
  return { seen, fetcher: fetcher as typeof fetch };
}

const host = (fetcher: typeof fetch, lifetime = 40) =>
  new GiteaHost({
    serverToken: "server-secret",
    apiUrl: "https://gitea.example/api/v1",
    fetch: fetcher,
    tokenLifetimeMs: lifetime,
  });

describe("the Gitea code host", () => {
  it("mints a scoped task token through basic authentication and revokes it in time", async () => {
    const { seen, fetcher } = scripted({
      "GET /user": { status: 200, body: { login: "kaelvik-service" } },
      "POST /users/kaelvik-service/tokens": { status: 201, body: { id: 42, sha1: "x".repeat(40) } },
      "DELETE /users/kaelvik-service/tokens/42": { status: 204, body: {} },
    });
    const minted = await host(fetcher).token("acme/app", 1000);
    expect(minted.token).toBe("x".repeat(40));
    expect(minted.expiresAt).toBe(1000 + 40);
    const mint = seen.find((call) => call.method === "POST");
    expect(mint?.auth).toBe(
      `Basic ${Buffer.from("kaelvik-service:server-secret").toString("base64")}`,
    );
    expect((mint?.body as { scopes: string[] } | undefined)?.scopes).toEqual(["write:repository"]);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(seen.some((call) => call.method === "DELETE" && call.url.endsWith("/tokens/42"))).toBe(
      true,
    );
  });

  it("opens a pull request with the GitHub-shaped body", async () => {
    const { seen, fetcher } = scripted({
      "GET /user": { status: 200, body: { login: "kaelvik-service" } },
      "POST /repos/acme/app/pulls": { status: 201, body: pr() },
      "GET /repos/acme/app/pulls/7": { status: 200, body: pr() },
    });
    const opened = await host(fetcher).openPullRequest(
      "acme/app",
      { branch: "feature/x", base: "main", title: "Add x", body: "the body" },
      0,
    );
    expect(opened.target).toBe("7");
    expect(opened.ours).toBe(true);
    expect(opened.commit).toBe(HEAD);
    const creation = seen.find((call) => call.method === "POST" && call.url.endsWith("/pulls"));
    expect(creation?.body).toMatchObject({ head: "feature/x", base: "main", title: "Add x" });
  });

  it("returns the pull request already open for the branch when creation conflicts", async () => {
    const { fetcher } = scripted({
      "GET /user": { status: 200, body: { login: "kaelvik-service" } },
      "POST /repos/acme/app/pulls": {
        status: 409,
        body: { message: "pull request already exists" },
      },
      "GET /repos/acme/app/pulls?state=open": { status: 200, body: [pr()] },
      "GET /repos/acme/app/pulls/7": { status: 200, body: pr() },
    });
    const opened = await host(fetcher).openPullRequest(
      "acme/app",
      { branch: "feature/x", base: "main", title: "Add x", body: "" },
      0,
    );
    expect(opened.target).toBe("7");
  });

  it("reads the pinned diff through the patch download and verifies the pins twice", async () => {
    const diff = "diff --git a/x b/x\n+added\n";
    const { seen, fetcher } = scripted({
      "GET /user": { status: 200, body: { login: "kaelvik-service" } },
      "GET /repos/acme/app/pulls/7": { status: 200, body: pr() },
      "GET /repos/acme/app/pulls/7.diff": { status: 200, body: diff },
    });
    const snap = await host(fetcher).pullRequestSnapshot("acme/app", "7", 0);
    expect(snap?.diff).toBe(diff);
    expect(snap?.commit).toBe(HEAD);
    expect(snap?.baseCommit).toBe(BASE);
    expect(seen.filter((call) => call.url === "/repos/acme/app/pulls/7")).toHaveLength(2);
  });

  it("refuses to comment when the head moved", async () => {
    const { fetcher } = scripted({
      "GET /user": { status: 200, body: { login: "kaelvik-service" } },
      "GET /repos/acme/app/pulls/7": { status: 200, body: pr() },
    });
    await expect(
      host(fetcher).commentOnPullRequest("acme/app", "7", "body", 0, "0".repeat(40)),
    ).rejects.toThrow("moved");
  });

  it("posts the review as a COMMENT event after revalidating", async () => {
    const { seen, fetcher } = scripted({
      "GET /user": { status: 200, body: { login: "kaelvik-service" } },
      "GET /repos/acme/app/pulls/7": { status: 200, body: pr() },
      "POST /repos/acme/app/pulls/7/reviews": { status: 200, body: { id: 3 } },
    });
    await host(fetcher).commentOnPullRequest("acme/app", "7", "the review", 0, HEAD);
    const review = seen.find((call) => call.method === "POST" && call.url.endsWith("/reviews"));
    expect(review?.body).toEqual({ body: "the review", event: "COMMENT" });
  });

  it("finds the marker in earlier reviews", async () => {
    const { fetcher } = scripted({
      "GET /repos/acme/app/pulls/7/reviews": {
        status: 200,
        body: [{ id: 1, body: "noise kaelvik-review-job-9 more" }],
      },
    });
    expect(
      await host(fetcher).hasPullRequestComment("acme/app", "7", "kaelvik-review-job-9", 0),
    ).toBe(true);
    expect(
      await host(fetcher).hasPullRequestComment("acme/app", "7", "kaelvik-review-job-10", 0),
    ).toBe(false);
  });
});
