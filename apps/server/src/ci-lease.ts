import { sql } from "drizzle-orm";

/** A lease belongs to one immutable revision, not merely to a task or branch. */
export interface CiLease {
  submission: string;
  commit: string;
  version: number;
}

export const CI_LEASE = sql`interval '5 minutes'`;

/** Use on runner_submissions AS s, both for recording a verdict and creating a repair. */
export const ownsPoll = (lease: CiLease) => sql`
  s.id = ${lease.submission} and s.commit = ${lease.commit}
  and s.ci_poll_version = ${lease.version} and s.ci_claimed_at > now() - ${CI_LEASE}
  and s.status = 'opened' and s.ci_state in ('', 'pending', 'passing', 'failing', 'unknown')
  and not exists (
    select 1 from runner_submissions newer
    where newer.repo = s.repo and newer.branch = s.branch and newer.status = 'opened'
      and (newer.created_at, newer.id) > (s.created_at, s.id)
  )`;
