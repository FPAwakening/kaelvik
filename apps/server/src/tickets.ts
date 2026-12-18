/**
 * Ticket-system adapters (FR-GIT-06): one normalized shape over Jira,
 * ZenTao (禅道) and TAPD so the rest of the control plane never sees which
 * the organization runs. Each source lists the open tickets its configured
 * query returns and writes the outcome of a runner task back onto the
 * ticket as a comment/note. Credentials stay on the server.
 */
import { GitHostError } from "./github-app.js";

/** One work item, normalized; `detail` feeds the task prompt. */
export interface Ticket {
  /** The human-facing key: `ERP-123`, a ZenTao story id, a TAPD story id. */
  key: string;
  title: string;
  status: string;
  url: string;
  /** Free-form body, may be ""; sized for a prompt before use. */
  detail: string;
  assignee: string;
}

export interface TicketSpec {
  kind: "jira" | "zentao" | "tapd";
  /** The system's base address, e.g. `https://jira.internal.example`. */
  url: string;
  /** The credential: Jira PAT or user API token, ZenTao password or token, TAPD api_password. */
  token: string;
  /** The account for systems that authenticate as a user (Jira basic, ZenTao, TAPD). */
  user?: string | undefined;
  /** The listing restriction: a JQL clause, a ZenTao product id, a TAPD status filter. */
  query?: string | undefined;
  /** TAPD's workspace id; unused by the other kinds. */
  workspace?: string | undefined;
}

export interface TicketSource {
  /** The open work items the configured query returns. */
  list(now: number): Promise<Ticket[]>;
  /** Writes a task's outcome onto the ticket as a comment. */
  report(key: string, text: string, now: number, deliveryId: string): Promise<void>;
}

const ISSUE_KEY = /^[A-Za-z][A-Za-z0-9_]{0,30}[-:]?\d{1,10}$|^\d{1,12}$/;

async function call(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  const text = (await response.text()).slice(0, 1_000_000);
  let parsed: unknown;
  try {
    parsed = text === "" ? {} : JSON.parse(text);
  } catch {
    parsed = {};
  }
  return { status: response.status, body: parsed };
}

const keyChecked = (key: string): string => {
  if (!ISSUE_KEY.test(key)) throw new GitHostError(400, "That is not a ticket key.");
  return key;
};

/** Jira Cloud or Data Center: `Bearer` for a PAT, `Basic` for user + API token. */
class JiraTickets implements TicketSource {
  readonly #url: string;
  readonly #auth: string;
  readonly #jql: string;

  constructor(spec: TicketSpec) {
    this.#url = spec.url.replace(/\/+$/, "");
    this.#auth =
      spec.user === undefined || spec.user === ""
        ? `Bearer ${spec.token}`
        : `Basic ${Buffer.from(`${spec.user}:${spec.token}`).toString("base64")}`;
    // "assignee = currentUser()" reads whoever the credential belongs to, so
    // a service account sees its own queue when nothing else is configured.
    this.#jql =
      spec.query ?? "assignee = currentUser() AND resolution = EMPTY ORDER BY updated DESC";
  }

  async list(): Promise<Ticket[]> {
    const answer = await call(`${this.#url}/rest/api/2/search`, {
      method: "POST",
      headers: { authorization: this.#auth, "content-type": "application/json" },
      body: JSON.stringify({
        jql: this.#jql,
        maxResults: 50,
        fields: ["summary", "status", "description", "assignee"],
      }),
    });
    if (answer.status !== 200 || !Array.isArray((answer.body as { issues?: unknown }).issues)) {
      throw new GitHostError(
        502,
        `The ticket system answered ${answer.status} when listing issues.`,
      );
    }
    const text = (value: unknown): string => {
      // A string on Jira Server, an Atlassian document on Jira Cloud.
      if (typeof value === "string") return value;
      if (typeof value !== "object" || value === null) return "";
      const parts: string[] = [];
      const walk = (node: unknown) => {
        if (typeof node !== "object" || node === null) return;
        const record = node as Record<string, unknown>;
        if (typeof record.text === "string") parts.push(record.text);
        if (Array.isArray(record.content)) for (const inner of record.content) walk(inner);
      };
      walk(value);
      return parts.join(" ");
    };
    return ((answer.body as { issues: unknown[] }).issues as Record<string, unknown>[]).map(
      (issue) => {
        const fields = (issue.fields ?? {}) as Record<string, unknown>;
        return {
          key: String(issue.key ?? ""),
          title: String(fields.summary ?? ""),
          status: String((fields.status as { name?: unknown } | undefined)?.name ?? ""),
          url: `${this.#url}/browse/${String(issue.key ?? "")}`,
          detail: text(fields.description).slice(0, 4_000),
          assignee: String(
            (fields.assignee as { displayName?: unknown } | undefined)?.displayName ?? "",
          ),
        };
      },
    );
  }

  async report(key: string, text: string, _now: number, deliveryId: string): Promise<void> {
    const answer = await call(`${this.#url}/rest/api/2/issue/${keyChecked(key)}/comment`, {
      method: "POST",
      headers: {
        authorization: this.#auth,
        "content-type": "application/json",
        "idempotency-key": deliveryId,
      },
      body: JSON.stringify({ body: text }),
    });
    if (answer.status !== 200 && answer.status !== 201) {
      throw new GitHostError(
        502,
        `The ticket system answered ${answer.status} when commenting on ${key}.`,
      );
    }
  }
}

/**
 * ZenTao (禅道) 18.x open API: the account signs in once for a session token,
 * which the source then caches until it nears expiry. `query` narrows the
 * listing to one product's stories when set.
 */
class ZenTaoTickets implements TicketSource {
  readonly #url: string;
  readonly #spec: TicketSpec;
  #session: { token: string; until: number } | undefined;

  constructor(spec: TicketSpec) {
    this.#url = spec.url.replace(/\/+$/, "");
    this.#spec = spec;
  }

  async #token(now: number): Promise<string> {
    if (this.#session !== undefined && now < this.#session.until) return this.#session.token;
    // A pre-minted token (no account configured) is used as-is; with an
    // account the configured token is the password and a session is minted.
    if (this.#spec.user === undefined || this.#spec.user === "") return this.#spec.token;
    const answer = await call(`${this.#url}/api.php/v1/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ account: this.#spec.user, password: this.#spec.token }),
    });
    const token = (answer.body as { token?: unknown }).token;
    if (answer.status !== 200 && answer.status !== 201) {
      throw new GitHostError(502, `The ticket system answered ${answer.status} at sign-in.`);
    }
    if (typeof token !== "string" || token === "") {
      throw new GitHostError(502, "The ticket system did not return a session token.");
    }
    // ZenTao tokens live about an hour; renew five minutes early.
    this.#session = { token, until: now + 55 * 60_000 };
    return token;
  }

  async list(now: number): Promise<Ticket[]> {
    const token = await this.#token(now);
    const product = this.#spec.query ?? "";
    const path =
      product === ""
        ? `${this.#url}/api.php/v1/stories?limit=50`
        : `${this.#url}/api.php/v1/products/${encodeURIComponent(product)}/stories?limit=50`;
    const answer = await call(path, {
      method: "GET",
      headers: { token, "content-type": "application/json" },
    });
    const body = answer.body as { stories?: unknown };
    if (answer.status !== 200 || !Array.isArray(body.stories)) {
      throw new GitHostError(
        502,
        `The ticket system answered ${answer.status} when listing stories.`,
      );
    }
    return (body.stories as Record<string, unknown>[])
      .filter((story) => String(story.status ?? "") !== "closed")
      .map((story) => {
        const assigned = story.assignedTo;
        return {
          key: String(story.id ?? ""),
          title: String(story.title ?? ""),
          status: String(story.status ?? ""),
          url: `${this.#url}/story-view-${String(story.id ?? "")}.html`,
          detail: String(story.spec ?? "")
            .replace(/<[^>]+>/g, " ")
            .slice(0, 4_000),
          assignee:
            typeof assigned === "string" ? assigned : String(assigned ?? "").replace(/[[\]"]/g, ""),
        };
      });
  }

  async report(key: string, text: string, now: number, deliveryId: string): Promise<void> {
    const token = await this.#token(now);
    const answer = await call(
      `${this.#url}/api.php/v1/stories/${encodeURIComponent(keyChecked(key))}/actions`,
      {
        method: "POST",
        headers: { token, "content-type": "application/json", "idempotency-key": deliveryId },
        body: JSON.stringify({ action: "comment", comment: text }),
      },
    );
    if (answer.status !== 200 && answer.status !== 201) {
      throw new GitHostError(
        502,
        `The ticket system answered ${answer.status} when commenting on ${key}.`,
      );
    }
  }
}

/** TAPD open API: `api_user`/`api_password` basic auth inside one workspace. */
class TapdTickets implements TicketSource {
  readonly #url: string;
  readonly #auth: string;
  readonly #workspace: string;
  readonly #status: string;

  constructor(spec: TicketSpec) {
    if (spec.workspace === undefined || spec.workspace === "") {
      throw new GitHostError(400, "TAPD needs a workspace id.");
    }
    this.#url = (spec.url === "" ? "https://api.tapd.cn" : spec.url).replace(/\/+$/, "");
    this.#auth = `Basic ${Buffer.from(`${spec.user ?? "api_user"}:${spec.token}`).toString("base64")}`;
    this.#workspace = spec.workspace;
    this.#status = spec.query ?? "";
  }

  async list(): Promise<Ticket[]> {
    const status = this.#status === "" ? "" : `&status=${encodeURIComponent(this.#status)}`;
    const answer = await call(
      `${this.#url}/stories?workspace_id=${encodeURIComponent(this.#workspace)}&limit=50${status}`,
      { method: "GET", headers: { authorization: this.#auth } },
    );
    const body = answer.body as { status?: unknown; data?: unknown };
    if (answer.status !== 200 || body.status !== 1 || !Array.isArray(body.data)) {
      throw new GitHostError(
        502,
        `The ticket system answered ${answer.status} when listing stories.`,
      );
    }
    return (body.data as Record<string, unknown>[]).map((entry) => {
      const story = (entry.Story ?? entry) as Record<string, unknown>;
      const id = String(story.id ?? "");
      return {
        key: id,
        title: String(story.name ?? ""),
        status: String(story.status ?? ""),
        url: `https://www.tapd.cn/${this.#workspace}/prong/stories/view/${id}`,
        detail: String(story.description ?? "")
          .replace(/<[^>]+>/g, " ")
          .slice(0, 4_000),
        assignee:
          String(story.owner ?? "")
            .split(";")[0]
            ?.trim() ?? "",
      };
    });
  }

  async report(key: string, text: string, _now: number, deliveryId: string): Promise<void> {
    const answer = await call(`${this.#url}/comments`, {
      method: "POST",
      headers: {
        authorization: this.#auth,
        "content-type": "application/json",
        "idempotency-key": deliveryId,
      },
      body: JSON.stringify({
        workspace_id: this.#workspace,
        entry_type: "stories",
        entry_id: keyChecked(key),
        author: "kaelvik",
        description: text,
      }),
    });
    const body = answer.body as { status?: unknown };
    if (answer.status !== 200 || body.status !== 1) {
      throw new GitHostError(
        502,
        `The ticket system answered ${answer.status} when commenting on ${key}.`,
      );
    }
  }
}

/** The source `spec` describes, or undefined when no integration is configured. */
export function ticketSource(spec: TicketSpec | undefined): TicketSource | undefined {
  if (spec === undefined) return undefined;
  if (spec.url === "") return undefined;
  switch (spec.kind) {
    case "jira":
      return new JiraTickets(spec);
    case "zentao":
      return new ZenTaoTickets(spec);
    case "tapd":
      return new TapdTickets(spec);
  }
}
