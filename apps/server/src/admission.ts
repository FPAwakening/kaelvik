import { sql } from "drizzle-orm";

/**
 * Whether one more account may become active in an organization. Server
 * plugins contribute checks (`ServerPlugin.admission`); a check answers with
 * a refusal message, or nothing to let the account through. Without any
 * check every account is admitted.
 */
export type AdmissionCheck = (input: {
  org: string;
  /** Accounts already active in the organization (`users.status = 'active'`). */
  activeAccounts: number;
}) => Promise<string | undefined> | string | undefined;

/** Minimal shape of the scoped transaction handle `Database.within` passes. */
interface Executor {
  execute(query: unknown): Promise<unknown>;
}

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows: T[] }).rows) as T[];
}

export class AdmissionRefused extends Error {
  readonly code = "admission_refused";
}

export class Admission {
  constructor(private readonly checks: readonly AdmissionCheck[] = []) {}

  /**
   * Call inside the transaction that is about to add an active account (create
   * one, or re-enable a disabled one). Serializes per organization so two
   * concurrent sign-ins are judged one after the other. Throws AdmissionRefused
   * when a check refuses.
   */
  async assertAdmissible(db: Executor, org: string): Promise<void> {
    if (this.checks.length === 0) return;
    // Serializes admission per organization without needing row locks on a table the app role may not lock.
    await db.execute(sql`select pg_advisory_xact_lock(hashtext(${org}))`);
    const [row] = rowsOf<{ n: number | string }>(
      await db.execute(
        sql`select count(*)::int as n from users where org_id = ${org} and status = 'active'`,
      ),
    );
    const activeAccounts = Number(row?.n ?? 0);
    for (const check of this.checks) {
      const refusal = await check({ org, activeAccounts });
      if (refusal !== undefined) throw new AdmissionRefused(refusal);
    }
  }
}
