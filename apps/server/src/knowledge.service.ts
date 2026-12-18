import { and, eq, or, sql } from "drizzle-orm";
import type { Database } from "./database.js";
import { knowledgeDocs } from "./schema.js";

const UUID = /^[0-9a-f-]{36}$/;
const KINDS = new Set(["doc", "spec", "mr"]);

export interface KnowledgeDoc {
  id: string;
  kind: string;
  title: string;
  url: string;
  projects: string[];
  departments: string[];
  addedBy: string;
  createdAt: number;
}

export interface KnowledgeHit extends KnowledgeDoc {
  /** Score for ordering only; not a stable measure. */
  score: number;
  /** The passage around the first body match, or the body's head. */
  snippet: string;
}

export class KnowledgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function clean(kind: string, value: string, max: number, multiline = false): string {
  const text = value.trim();
  const hasControl = [...text].some((char) => {
    const code = char.charCodeAt(0);
    // A document body keeps its line breaks and indentation; titles and
    // links stay single-line, and nothing keeps the rest of the control range.
    if (multiline && (code === 9 || code === 10 || code === 13)) return false;
    return code < 32 || code === 127;
  });
  if (text === "" || text.length > max || hasControl) {
    throw new KnowledgeError("invalid_input", `invalid ${kind}`);
  }
  return text;
}

function list(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => item !== "")
    : [];
}

function shape(row: typeof knowledgeDocs.$inferSelect): KnowledgeDoc {
  return {
    id: row.id,
    kind: row.kind,
    title: row.title,
    url: row.url,
    projects: row.projects.split(",").filter((item) => item !== ""),
    departments: row.departments.split(",").filter((item) => item !== ""),
    addedBy: row.addedBy,
    createdAt: row.createdAt.getTime(),
  };
}

/**
 * Query words: lowercase runs of letters, digits and CJK, longest and
 * rarest-prefixed first. Anything that yields nothing matches nothing —
 * the caller's wording was too thin to search with.
 */
function termsOf(query: string): string[] {
  return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])]
    .map((term) => term.slice(0, 40))
    .filter((term) => term !== "")
    .slice(0, 12);
}

/** A window around the first term in the body; the head when nothing matched there. */
function snippetOf(body: string, terms: readonly string[]): string {
  const lower = body.toLowerCase();
  let at = -1;
  for (const term of terms) {
    const found = lower.indexOf(term);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  if (at < 0) return body.slice(0, 280);
  const from = Math.max(0, at - 80);
  const to = Math.min(body.length, at + 200);
  return `${from > 0 ? "…" : ""}${body.slice(from, to)}${to < body.length ? "…" : ""}`;
}

/**
 * The organization's knowledge base (FR-KB-02): documents, interface specs
 * and merged-request digests members' agents can search. Retrieval honors
 * the member's own department and the project they ask from (FR-KB-03):
 * an entry scoped to other projects or departments simply does not appear.
 * Scoring is lexical — the title weighs triple; no text leaves the server.
 */
export class KnowledgeService {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async add(
    org: string,
    input: {
      kind?: string;
      title: string;
      body: string;
      url?: string;
      projects?: unknown;
      departments?: unknown;
    },
    addedBy: string,
  ): Promise<KnowledgeDoc> {
    const kind = input.kind === undefined || input.kind === "" ? "doc" : String(input.kind);
    if (!KINDS.has(kind)) {
      throw new KnowledgeError("invalid_input", `kind must be one of ${[...KINDS].join(", ")}`);
    }
    const title = clean("title", input.title, 300);
    const body = clean("body", input.body, 200_000, true);
    const url = input.url === undefined || input.url === "" ? "" : clean("url", input.url, 2000);
    const projects = list(input.projects)
      .map((item) => item.toLowerCase())
      .slice(0, 50);
    const departments = list(input.departments).slice(0, 50);
    return this.#db.within(org, async (db) => {
      const [row] = await db
        .insert(knowledgeDocs)
        .values({
          orgId: org,
          kind,
          title,
          url,
          body,
          projects: projects.join(","),
          departments: departments.join(","),
          addedBy,
        })
        .returning();
      if (row === undefined) throw new Error("the entry was not created");
      return shape(row);
    });
  }

  list(org: string): Promise<KnowledgeDoc[]> {
    return this.#db.within(org, async (db) => {
      const rows = await db.select().from(knowledgeDocs).orderBy(sql`created_at desc`).limit(1000);
      return rows.map(shape);
    });
  }

  async remove(org: string, id: string): Promise<boolean> {
    if (!UUID.test(id)) return false;
    return this.#db.within(org, async (db) => {
      const removed = await db
        .delete(knowledgeDocs)
        .where(and(eq(knowledgeDocs.orgId, org), eq(knowledgeDocs.id, id)))
        .returning({ id: knowledgeDocs.id });
      return removed.length > 0;
    });
  }

  /**
   * What the member asking may see: entries without scope, plus entries
   * scoped to their project (when they ask from one) or their department.
   */
  async search(
    org: string,
    query: string,
    scope: { project?: string | undefined; department?: string | undefined },
    limit = 10,
  ): Promise<KnowledgeHit[]> {
    const terms = termsOf(query);
    if (terms.length === 0) return [];
    return this.#db.within(org, async (db) => {
      // Candidates are any row mentioning a term, newest first, bounded —
      // scoring and permission filtering happen in code where they can read.
      const conditions = terms.map(
        (term) => sql`(lower(title) like ${`%${term}%`} or lower(body) like ${`%${term}%`})`,
      );
      const rows = await db
        .select()
        .from(knowledgeDocs)
        .where(or(...conditions))
        .orderBy(sql`created_at desc`)
        .limit(500);
      const hits: KnowledgeHit[] = [];
      for (const row of rows) {
        const doc = shape(row);
        const visible =
          (doc.projects.length === 0 ||
            (scope.project !== undefined && doc.projects.includes(scope.project))) &&
          (doc.departments.length === 0 ||
            (scope.department !== undefined &&
              scope.department !== "" &&
              doc.departments.includes(scope.department)));
        if (!visible) continue;
        const title = doc.title.toLowerCase();
        const body = row.body.toLowerCase();
        let score = 0;
        for (const term of terms) {
          if (title.includes(term)) score += 3;
          if (body.includes(term)) score += 1;
        }
        if (score === 0) continue;
        hits.push({ ...doc, score, snippet: snippetOf(row.body, terms) });
      }
      hits.sort((a, b) => b.score - a.score || b.createdAt - a.createdAt);
      return hits.slice(0, limit);
    });
  }
}
