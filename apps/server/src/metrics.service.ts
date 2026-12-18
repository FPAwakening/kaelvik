import { Injectable } from "@nestjs/common";
import { sql } from "drizzle-orm";
import type { Database } from "./database.js";

/** One counter line in the report: a label set and its value. */
interface Series {
  org: string;
  model?: string;
  status?: number;
  kind?: string;
  value: number;
}

/**
 * Turns the usage and membership tables into a Prometheus text exposition for
 * `GET /metrics` (ADR 0101): the smallest report an operator can scrape to see
 * who is spending what, without storing a single new row.
 */
@Injectable()
export class MetricsService {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async report(): Promise<string> {
    const lines: string[] = [];
    const requests: Series[] = [];
    const tokens: Series[] = [];
    const members: Series[] = [];
    for (const org of await this.#db.organizations()) {
      const usage = await this.#db.within(org.id, async (db) => {
        const result = (await db.execute(
          sql`select model, status, count(*)::int as requests,
                     coalesce(sum(input_tokens), 0)::bigint as input,
                     coalesce(sum(output_tokens), 0)::bigint as output,
                     coalesce(sum(cached_tokens), 0)::bigint as cached
              from model_usage group by model, status`,
        )) as unknown as {
          rows: {
            model: string;
            status: number;
            requests: number;
            input: string | number;
            output: string | number;
            cached: string | number;
          }[];
        };
        return result.rows;
      });
      for (const row of usage) {
        requests.push({
          org: org.slug,
          model: row.model,
          status: row.status,
          value: row.requests,
        });
        for (const [kind, value] of [
          ["input", row.input],
          ["output", row.output],
          ["cached", row.cached],
        ] as const) {
          tokens.push({ org: org.slug, model: row.model, kind, value: Number(value) });
        }
      }
      const roster = await this.#db.within(org.id, async (db) => {
        const result = (await db.execute(
          sql`select status, count(*)::int as n from users group by status`,
        )) as unknown as { rows: { status: string; n: number }[] };
        return result.rows;
      });
      for (const row of roster) {
        members.push({ org: org.slug, kind: row.status, value: row.n });
      }
    }
    lines.push("# HELP kaelvik_llm_requests_total Model requests relayed, by outcome status.");
    lines.push("# TYPE kaelvik_llm_requests_total counter");
    for (const row of requests) {
      lines.push(
        `kaelvik_llm_requests_total{org=${label(row.org)},model=${label(row.model ?? "")},status=${label(String(row.status ?? ""))}} ${row.value}`,
      );
    }
    lines.push("# HELP kaelvik_llm_tokens_total Tokens consumed, by direction.");
    lines.push("# TYPE kaelvik_llm_tokens_total counter");
    for (const row of tokens) {
      lines.push(
        `kaelvik_llm_tokens_total{org=${label(row.org)},model=${label(row.model ?? "")},kind=${label(row.kind ?? "")}} ${row.value}`,
      );
    }
    lines.push("# HELP kaelvik_members Members on the roster, by status.");
    lines.push("# TYPE kaelvik_members gauge");
    for (const row of members) {
      lines.push(
        `kaelvik_members{org=${label(row.org)},status=${label(row.kind ?? "")}} ${row.value}`,
      );
    }
    return `${lines.join("\n")}\n`;
  }
}

/** Escapes a label value the way the exposition format needs. */
function label(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}
