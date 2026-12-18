import {
  bigint,
  boolean,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";

export const organizations = pgTable("organizations", {
  id: uuid("id").primaryKey().defaultRandom(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  status: text("status").notNull().default("active"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Every published version of an organization's policy. Rows are never changed. */
export const policyVersions = pgTable("policy_versions", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  version: integer("version").notNull(),
  /** The procedures as JSON text, exactly as validated at publication. */
  content: text("content").notNull(),
  publishedBy: text("published_by").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** People, as their identity source knows them; `passwordHash` holds a salted scrypt digest for `local` accounts only. */
export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  provider: text("provider").notNull(),
  /** The identity source's stable identifier; a rename there does not create a new user here. */
  externalId: text("external_id").notNull(),
  login: text("login").notNull(),
  name: text("name").notNull(),
  role: text("role").notNull().default("member"),
  /** Salted scrypt digest (`scrypt$<salt>$<key>`) for `provider = 'local'`; empty for federated accounts. */
  passwordHash: text("password_hash").notNull().default(""),
  /** The department the member belongs to; names the layer of standards and the budget that apply (FR-CS-01, FR-MG-05). */
  department: text("department").notNull().default(""),
  /** The member's Feishu operator id, registered so card clicks can be attributed (ADR 0014). */
  feishuOpenId: text("feishu_open_id"),
  /** The member's WeCom userid, registered so card clicks can be attributed (ADR 0016). */
  wecomUserId: text("wecom_user_id"),
  /** The member's DingTalk staff userId, registered so card clicks can be attributed (ADR 0017). */
  dingtalkUserId: text("dingtalk_user_id"),
  status: text("status").notNull().default("active"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
});

/** Sign-ins. Only the hash of a session token is stored. */
export const sessions = pgTable("sessions", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  userId: uuid("user_id").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  /** The registered device this session runs on; empty for sign-ins before devices existed. */
  deviceKey: text("device_key").notNull().default(""),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

/** Machines a member signs in from. A revoked device kills every session bound to it. */
export const devices = pgTable("devices", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  userId: uuid("user_id").notNull(),
  /** The stable identifier the client generated for itself. */
  key: text("key").notNull(),
  /** What the person sees: the machine's name and system. */
  name: text("name").notNull(),
  /** The public key a device proved it holds at sign-in (ADR 0024); empty while unbound. */
  publicKey: text("public_key").notNull().default(""),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  lastSeenAt: timestamp("last_seen_at", { withTimezone: true }).notNull().defaultNow(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
});

/** What desktops reported. Rows are never changed; each carries the hash of the one before. */
export const auditEvents = pgTable("audit_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  /** Position in the organization's record, counting from one. */
  n: bigint("n", { mode: "number" }).notNull(),
  device: text("device").notNull(),
  log: text("log").notNull(),
  seq: bigint("seq", { mode: "number" }).notNull(),
  ts: bigint("ts", { mode: "number" }).notNull(),
  tool: text("tool").notNull(),
  target: text("target").notNull(),
  decision: text("decision").notNull(),
  detail: text("detail").notNull(),
  project: text("project").notNull(),
  actor: text("actor").notNull(),
  uploadedBy: text("uploaded_by").notNull(),
  receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  prevHash: text("prev_hash").notNull(),
  hash: text("hash").notNull(),
});

/** Where each organization's chain of audit records currently ends. */
export const auditChain = pgTable("audit_chain", {
  orgId: uuid("org_id").primaryKey(),
  n: bigint("n", { mode: "number" }).notNull().default(0),
  head: text("head").notNull().default(""),
});

/** Session replay (ADR 0027): the wrapped data key of one conversation. */
export const replayKeys = pgTable(
  "replay_keys",
  {
    orgId: uuid("org_id").notNull(),
    conversation: text("conversation").notNull(),
    /** The conversation's data key, AES-GCM-wrapped by the server's key-encrypting key, base64 as nonce.ciphertext. */
    wrappedDek: text("wrapped_dek").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** The repository (owner/name) the conversation's workspace is; empty when it is none. */
    project: text("project").notNull().default(""),
  },
  (table) => [primaryKey({ columns: [table.orgId, table.conversation] })],
);

/** One encrypted replay frame; the plaintext never rests on the control plane. */
export const replayFrames = pgTable(
  "replay_frames",
  {
    orgId: uuid("org_id").notNull(),
    conversation: text("conversation").notNull(),
    seq: bigint("seq", { mode: "number" }).notNull(),
    kind: text("kind").notNull(),
    /** SHA-256 of the canonical plaintext frame: duplicates drop by it, a differing one at the same seq is the fork alarm. */
    digest: text("digest").notNull(),
    nonce: text("nonce").notNull(),
    ciphertext: text("ciphertext").notNull(),
    uploadedBy: text("uploaded_by").notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.orgId, table.conversation, table.seq] })],
);

/** A read-only share link of one conversation's replay (ADR 0062); only the hash of its secret is kept. */
export const replayShares = pgTable(
  "replay_shares",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull(),
    tokenHash: text("token_hash").notNull(),
    conversation: text("conversation").notNull(),
    createdBy: text("created_by").notNull(),
    /** Comma-separated logins who may open it; empty means any active member of the organization. */
    audience: text("audience").notNull().default(""),
    /** True only when an organization administrator chose to share without redaction. */
    fullContent: boolean("full_content").notNull().default(false),
    note: text("note").notNull().default(""),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: text("revoked_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.orgId, table.id] })],
);

/** People allowed to join the first time they sign in. Removed once they have. */
export const invitations = pgTable(
  "invitations",
  {
    orgId: uuid("org_id").notNull(),
    provider: text("provider").notNull(),
    /** Sign-in name, lowercase. */
    login: text("login").notNull(),
    role: text("role").notNull().default("member"),
    invitedBy: text("invited_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.orgId, table.provider, table.login] })],
);

/** One row per model request relayed, for counting and limits. Holds no content. */
export const modelUsage = pgTable("model_usage", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  userId: uuid("user_id").notNull(),
  login: text("login").notNull(),
  model: text("model").notNull(),
  /** HTTP status of the outcome: 200, or what the model or the network answered. */
  status: integer("status").notNull(),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  cachedTokens: integer("cached_tokens").notNull().default(0),
  /** Prompt-cache write tokens, where the provider reported them. */
  cachedWriteTokens: integer("cached_write_tokens").notNull().default(0),
  /** The project the desktop said the request was for; empty outside one. */
  project: text("project").notNull().default(""),
  /** The member's department when the request was made, for department budgets. */
  department: text("department").notNull().default(""),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Repositories the organization has registered as projects. */
export const projects = pgTable("projects", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  /** `owner/name`, lowercase. */
  key: text("key").notNull(),
  name: text("name").notNull(),
  /** Restricted work: the model gateway only relays it to models marked internal. */
  restricted: boolean("restricted").notNull().default(false),
  /** Submitting for review needs another member's go-ahead first. */
  submitApproval: boolean("submit_approval").notNull().default(false),
  /** The whole project's daily token budget across every member; null or 0 means uncapped (FR-MG-05). */
  dailyTokens: integer("daily_tokens"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** An act someone asked to make that only proceeds when another member agrees. */
export const approvals = pgTable("approvals", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  /** Who asked. They may never decide their own request. */
  requesterId: uuid("requester_id").notNull(),
  submissionCommit: text("submission_commit"),
  /** What kind of act this is: interactive "submit" or runner "runner-submit". */
  kind: text("kind").notNull(),
  /** What the act concerns: a project key, or for runner submissions the key and task id. */
  target: text("target").notNull(),
  /** One line for the approver, in the organization's own language. */
  summary: text("summary").notNull(),
  /** pending | approved | denied | used | expired: an approved act is spent as it proceeds. */
  status: text("status").notNull().default("pending"),
  /** The member asked to shepherd the decision; metadata routes, never elevates. */
  assigneeId: uuid("assignee_id"),
  decidedBy: uuid("decided_by"),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  /** A non-maintainer assignee may recommend approval; an administrator still decides. */
  suggestedBy: uuid("suggested_by"),
  suggestedAt: timestamp("suggested_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  /** A request nobody has decided by then is dead and must be asked again. */
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
});

/**
 * Automatic pull-request review jobs. Metadata only: neither the diff nor
 * the generated review is stored here.
 */
export const reviewJobs = pgTable("review_jobs", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  repo: text("repo").notNull(),
  branch: text("branch").notNull(),
  base: text("base").notNull().default(""),
  title: text("title").notNull(),
  url: text("url").notNull(),
  /** The exact pull/merge request on the host, opaque to the control plane. */
  target: text("target").notNull().default(""),
  /** The commit the submission pinned, captured by the host when old desktops did not say. */
  commit: text("commit").notNull().default(""),
  /** The target-branch commit the review diff is compared against. */
  baseCommit: text("base_commit").notNull().default(""),
  reviewedCommit: text("reviewed_commit").notNull().default(""),
  requesterId: uuid("requester_id").notNull(),
  requesterLogin: text("requester_login").notNull(),
  requesterRole: text("requester_role").notNull().default("member"),
  status: text("status").notNull().default("pending"),
  error: text("error").notNull().default(""),
  model: text("model").notNull().default(""),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  attempts: integer("attempts").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
});

/** One-shot unattended agent tasks; prompt and answer are files under the data directory, never rows. */
export const runnerTasks = pgTable("runner_tasks", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  repo: text("repo").notNull(),
  creatorId: uuid("creator_id").notNull(),
  creatorLogin: text("creator_login").notNull(),
  /** The member asked to shepherd the task; empty until one is assigned. */
  assigneeId: uuid("assignee_id"),
  /** Login snapshot for display, like the creator's; the id remains the reference. */
  assigneeLogin: text("assignee_login"),
  status: text("status").notNull().default("pending"),
  error: text("error").notNull().default(""),
  /** Why the run itself ended, as the engine reported it. */
  reason: text("reason").notNull().default(""),
  verification: text("verification"),
  changed: integer("changed").notNull().default(0),
  inputTokens: integer("input_tokens").notNull().default(0),
  outputTokens: integer("output_tokens").notNull().default(0),
  /** The schedule that spawned it; empty for tasks a person created. */
  scheduleId: uuid("schedule_id"),
  scheduledFor: timestamp("scheduled_for", { withTimezone: true }),
  /** ADR 0018: "deferred" when the task may submit its work for review after the agent exits. */
  submitMode: text("submit_mode"),
  /** The base branch the creator asked for; empty means the repository default. */
  submitBaseRequested: text("submit_base_requested"),
  /** The base branch and commit pinned before the agent ran; verification anchors to these. */
  submitBase: text("submit_base"),
  submitBaseCommit: text("submit_base_commit"),
  submitTitle: text("submit_title"),
  /** FR-GIT-05: a CI-fix task clones and keeps this review head branch instead of creating its own. */
  submitHead: text("submit_head"),
  /** FR-GIT-05: the submission whose failing CI this task repairs; null for ordinary tasks. */
  fixOf: uuid("fix_of"),
  /** FR-GIT-06: the ticket this task was started from; empty for tasks a person queued. */
  ticketRef: text("ticket_ref").notNull().default(""),
  /** Whether this exact stage was delivered; a later CI verdict has a different key. */
  ticketNotified: boolean("ticket_notified").notNull().default(false),
  ticketStage: text("ticket_stage").notNull().default("outcome"),
  ticketClaimedAt: timestamp("ticket_claimed_at", { withTimezone: true }),
  ticketAttempts: integer("ticket_attempts").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
});

/** ADR 0018: one deferred submission per task. Metadata only — never the diff, the prompt or the write credential. */
export const runnerSubmissions = pgTable("runner_submissions", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  taskId: uuid("task_id").notNull(),
  repo: text("repo").notNull(),
  branch: text("branch").notNull(),
  base: text("base").notNull(),
  baseCommit: text("base_commit").notNull(),
  commit: text("commit").notNull(),
  title: text("title").notNull(),
  status: text("status").notNull().default("checking"),
  approvalId: uuid("approval_id"),
  url: text("url"),
  error: text("error").notNull().default(""),
  /** FR-GIT-05: the continuous-integration verdict on the opened pull request. */
  ciState: text("ci_state").notNull().default(""),
  ciDetail: text("ci_detail").notNull().default(""),
  ciCheckedAt: timestamp("ci_checked_at", { withTimezone: true }),
  ciPollVersion: integer("ci_poll_version").notNull().default(0),
  ciClaimedAt: timestamp("ci_claimed_at", { withTimezone: true }),
  brokerStartedAt: timestamp("broker_started_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
});

/** Recurring triggers for unattended tasks. The prompt is administrator configuration, not agent output. */
export const runnerSchedules = pgTable("runner_schedules", {
  id: uuid("id").primaryKey().defaultRandom(),
  orgId: uuid("org_id").notNull(),
  repo: text("repo").notNull(),
  prompt: text("prompt").notNull(),
  cron: text("cron").notNull(),
  creatorId: uuid("creator_id").notNull(),
  creatorLogin: text("creator_login").notNull(),
  enabled: boolean("enabled").notNull().default(true),
  /** ADR 0018: schedules use the same structured submit shape as one-shot tasks. */
  submitBaseRequested: text("submit_base_requested"),
  submitTitle: text("submit_title"),
  nextRunAt: timestamp("next_run_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/** Who has which role in which project. */
export const projectMembers = pgTable(
  "project_members",
  {
    orgId: uuid("org_id").notNull(),
    projectId: uuid("project_id").notNull(),
    userId: uuid("user_id").notNull(),
    role: text("role").notNull(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.userId] })],
);

/** A named bundle of capabilities the organization defined (ADR 0081). */
export const orgRoles = pgTable(
  "org_roles",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull().defaultRandom(),
    name: text("name").notNull(),
    /** The role or directory role it derived from at definition time; provenance only. */
    basedOn: text("based_on").notNull().default(""),
    capabilities: text("capabilities").array().notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.orgId, table.id] })],
);

/**
 * A role attached to a member, standing (`expiresAt` null) or until it lapses
 * (ADR 0081). Revoking stamps `revokedAt`; the row stays as the record.
 */
export const userGrants = pgTable(
  "user_grants",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull().defaultRandom(),
    userId: uuid("user_id").notNull(),
    roleId: uuid("role_id").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    note: text("note").notNull().default(""),
    grantedBy: text("granted_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (table) => [primaryKey({ columns: [table.orgId, table.id] })],
);

/**
 * One knowledge-base entry (FR-KB-02): an internal document, an interface
 * spec, or a historical merge request's digest. `projects` and
 * `departments` are comma-separated scope lists — an entry named for a
 * project or department only answers searches from there; both empty means
 * it answers everyone (FR-KB-03).
 */
export const knowledgeDocs = pgTable(
  "knowledge_docs",
  {
    orgId: uuid("org_id").notNull(),
    id: uuid("id").notNull().defaultRandom(),
    kind: text("kind").notNull().default("doc"),
    title: text("title").notNull(),
    url: text("url").notNull().default(""),
    body: text("body").notNull(),
    projects: text("projects").notNull().default(""),
    departments: text("departments").notNull().default(""),
    addedBy: text("added_by").notNull().default(""),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.orgId, table.id] })],
);
