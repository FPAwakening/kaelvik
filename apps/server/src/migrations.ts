const ORG = "nullif(current_setting('kaelvik.org', true), '')::uuid";

/**
 * Schema changes, applied in order and never edited once released; a change
 * is a new entry. Every business table carries `org_id` and a row-level
 * security rule tying it to the organization of the current transaction.
 */
export const MIGRATIONS: readonly (readonly string[])[] = [
  [
    `do $$ begin create role kaelvik_app nologin; exception when duplicate_object then null; end $$`,
    `grant kaelvik_app to current_user`,

    `create table organizations (
       id uuid primary key default gen_random_uuid(),
       slug text not null unique,
       name text not null,
       status text not null default 'active',
       created_at timestamptz not null default now()
     )`,
    `insert into organizations (slug, name) values ('default', 'Default organization')`,
    `alter table organizations enable row level security`,
    `create policy org_isolation on organizations for select to kaelvik_app using (id = ${ORG})`,
    `grant select on organizations to kaelvik_app`,

    // Append-only: the application role can add a version but never change or remove one.
    `create table policy_versions (
       id uuid primary key default gen_random_uuid(),
       org_id uuid not null references organizations (id),
       version integer not null,
       content text not null,
       published_by text not null,
       created_at timestamptz not null default now(),
       unique (org_id, version)
     )`,
    `alter table policy_versions enable row level security`,
    `create policy org_isolation on policy_versions to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert on policy_versions to kaelvik_app`,
  ],
  [
    `create table users (
       id uuid primary key default gen_random_uuid(),
       org_id uuid not null references organizations (id),
       provider text not null,
       external_id text not null,
       login text not null,
       name text not null,
       role text not null default 'member',
       status text not null default 'active',
       created_at timestamptz not null default now(),
       last_login_at timestamptz,
       unique (org_id, provider, external_id)
     )`,
    `alter table users enable row level security`,
    `create policy org_isolation on users to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, update on users to kaelvik_app`,

    `create table sessions (
       id uuid primary key default gen_random_uuid(),
       org_id uuid not null references organizations (id),
       user_id uuid not null references users (id),
       token_hash text not null unique,
       created_at timestamptz not null default now(),
       expires_at timestamptz not null,
       revoked_at timestamptz
     )`,
    `alter table sessions enable row level security`,
    `create policy org_isolation on sessions to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, update on sessions to kaelvik_app`,
  ],
  [
    // Append-only: the application role can add a record but never change or remove one.
    `create table audit_events (
       id uuid primary key default gen_random_uuid(),
       org_id uuid not null references organizations (id),
       n bigint not null,
       device text not null,
       log text not null,
       seq bigint not null,
       ts bigint not null,
       tool text not null,
       target text not null,
       decision text not null,
       detail text not null,
       project text not null,
       actor text not null,
       uploaded_by text not null,
       received_at timestamptz not null default now(),
       prev_hash text not null,
       hash text not null,
       unique (org_id, n),
       unique (org_id, device, log, seq)
     )`,
    `alter table audit_events enable row level security`,
    `create policy org_isolation on audit_events to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert on audit_events to kaelvik_app`,

    `create table audit_chain (
       org_id uuid primary key references organizations (id),
       n bigint not null default 0,
       head text not null default ''
     )`,
    `alter table audit_chain enable row level security`,
    `create policy org_isolation on audit_chain to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, update on audit_chain to kaelvik_app`,
  ],
  [
    `create table invitations (
       org_id uuid not null references organizations (id),
       provider text not null,
       login text not null,
       role text not null default 'member',
       invited_by text not null,
       created_at timestamptz not null default now(),
       primary key (org_id, provider, login)
     )`,
    `alter table invitations enable row level security`,
    `create policy org_isolation on invitations to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, update, delete on invitations to kaelvik_app`,
  ],
  [
    `create table model_usage (
       id uuid primary key default gen_random_uuid(),
       org_id uuid not null references organizations (id),
       user_id uuid not null references users (id),
       login text not null,
       model text not null,
       status integer not null,
       input_tokens integer not null default 0,
       output_tokens integer not null default 0,
       cached_tokens integer not null default 0,
       created_at timestamptz not null default now()
     )`,
    `create index model_usage_recent on model_usage (org_id, user_id, created_at)`,
    `alter table model_usage enable row level security`,
    `create policy org_isolation on model_usage to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert on model_usage to kaelvik_app`,
  ],
  [
    `create table projects (
       id uuid primary key default gen_random_uuid(),
       org_id uuid not null references organizations (id),
       key text not null,
       name text not null,
       created_at timestamptz not null default now(),
       unique (org_id, key)
     )`,
    `alter table projects enable row level security`,
    `create policy org_isolation on projects to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, update, delete on projects to kaelvik_app`,

    `create table project_members (
       org_id uuid not null references organizations (id),
       project_id uuid not null references projects (id),
       user_id uuid not null references users (id),
       role text not null,
       primary key (project_id, user_id)
     )`,
    `alter table project_members enable row level security`,
    `create policy org_isolation on project_members to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, update, delete on project_members to kaelvik_app`,
  ],
  [
    // The gateway's models. Keys are never stored: key_env names the server variable holding one.
    `create table org_models (
       org_id uuid not null references organizations (id),
       key text not null,
       label text not null,
       base_url text not null,
       model text not null,
       key_env text not null,
       context_tokens integer not null default 128000,
       daily_tokens bigint not null default 0,
       roles text not null default '',
       projects text not null default '',
       input_price numeric not null default 0,
       output_price numeric not null default 0,
       is_default boolean not null default false,
       enabled boolean not null default true,
       created_at timestamptz not null default now(),
       updated_at timestamptz not null default now(),
       primary key (org_id, key)
     )`,
    `alter table org_models enable row level security`,
    `create policy org_isolation on org_models to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, update, delete on org_models to kaelvik_app`,
    `alter table model_usage add column project text not null default ''`,
  ],
  [
    // Restricted projects and the models that may serve them.
    `alter table projects add column restricted boolean not null default false`,
    `alter table org_models add column internal boolean not null default false`,
  ],
  [
    // Registered devices: a session names the device it runs on, and a revoked
    // device takes every session bound to it down at the token check.
    `alter table sessions add column device_key text not null default ''`,
    `create table devices (
       id uuid primary key default gen_random_uuid(),
       org_id uuid not null references organizations (id),
       user_id uuid not null references users (id),
       key text not null,
       name text not null,
       created_at timestamptz not null default now(),
       last_seen_at timestamptz not null default now(),
       revoked_at timestamptz,
       unique (org_id, key)
     )`,
    `alter table devices enable row level security`,
    `create policy org_isolation on devices to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, update on devices to kaelvik_app`,
  ],
  [
    // Asking another member's go-ahead before an act proceeds. A project that
    // marks submit_approval makes its pushes for review wait for one.
    `alter table projects add column submit_approval boolean not null default false`,
    `create table approvals (
       id uuid primary key default gen_random_uuid(),
       org_id uuid not null references organizations (id),
       requester_id uuid not null references users (id),
       kind text not null,
       target text not null,
       summary text not null,
       status text not null default 'pending',
       decided_by uuid references users (id),
       decided_at timestamptz,
       created_at timestamptz not null default now(),
       expires_at timestamptz not null
     )`,
    `alter table approvals enable row level security`,
    `create policy org_isolation on approvals to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, update on approvals to kaelvik_app`,
  ],
  [
    // Automatic review jobs: operational metadata only. The diff and the
    // generated review deliberately never enter this table.
    `create table review_jobs (
       id uuid primary key default gen_random_uuid(),
       org_id uuid not null references organizations (id),
       repo text not null,
       branch text not null,
       base text not null default '',
       title text not null,
       url text not null,
       target text not null default '',
       commit text not null default '',
       base_commit text not null default '',
       reviewed_commit text not null default '',
       requester_id uuid not null references users (id),
       requester_login text not null,
       requester_role text not null default 'member',
       status text not null default 'pending',
       error text not null default '',
       model text not null default '',
       input_tokens integer not null default 0,
       output_tokens integer not null default 0,
       attempts integer not null default 0,
       created_at timestamptz not null default now(),
       started_at timestamptz,
       finished_at timestamptz
     )`,
    `create index review_jobs_recent on review_jobs (org_id, created_at desc)`,
    `create unique index review_jobs_once on review_jobs (org_id, repo, target, commit) where commit <> ''`,
    `alter table review_jobs enable row level security`,
    `create policy org_isolation on review_jobs to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, update on review_jobs to kaelvik_app`,
  ],
  [
    // One-shot unattended agent tasks: lifecycle metadata only. The prompt
    // and the answer live in files under the data directory, never here.
    `create table runner_tasks (
       id uuid primary key default gen_random_uuid(),
       org_id uuid not null references organizations (id),
       repo text not null,
       creator_id uuid not null references users (id),
       creator_login text not null,
       status text not null default 'pending',
       error text not null default '',
       reason text not null default '',
       changed integer not null default 0,
       input_tokens integer not null default 0,
       output_tokens integer not null default 0,
       created_at timestamptz not null default now(),
       started_at timestamptz,
       finished_at timestamptz
     )`,
    `create index runner_tasks_recent on runner_tasks (org_id, created_at desc)`,
    `alter table runner_tasks enable row level security`,
    `create policy org_isolation on runner_tasks to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, update on runner_tasks to kaelvik_app`,
  ],
  [
    // Recurring triggers (ADR 0013): the prompt is administrator configuration,
    // like policy content — never agent output, so it may live here.
    `alter table runner_tasks add column schedule_id uuid`,
    `create table runner_schedules (
       id uuid primary key default gen_random_uuid(),
       org_id uuid not null references organizations (id),
       repo text not null,
       prompt text not null,
       cron text not null,
       creator_id uuid not null references users (id),
       creator_login text not null,
       enabled boolean not null default true,
       next_run_at timestamptz,
       created_at timestamptz not null default now()
     )`,
    `create index runner_schedules_due on runner_schedules (org_id, next_run_at) where enabled`,
    `alter table runner_schedules enable row level security`,
    `create policy org_isolation on runner_schedules to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, update, delete on runner_schedules to kaelvik_app`,
  ],
  [
    // Interactive IM approval (ADR 0014): which Feishu operator is which member.
    `alter table users add column feishu_open_id text`,
    `create unique index users_feishu_open_id on users (org_id, feishu_open_id) where feishu_open_id is not null`,
  ],
  [
    // IM-triggered work (ADR 0015): which chat messages have been handled, so retries do not spawn twice.
    `create table im_events (
       org_id uuid not null,
       event_id text not null,
       created_at timestamptz not null default now(),
       primary key (org_id, event_id)
     )`,
    `alter table im_events enable row level security`,
    `create policy org_isolation on im_events to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert on im_events to kaelvik_app`,
  ],
  [
    // WeCom interactive approval (ADR 0016): which WeCom userid is which member.
    `alter table users add column wecom_user_id text`,
    `create unique index users_wecom_user_id on users (org_id, wecom_user_id) where wecom_user_id is not null`,
  ],
  [
    // Deferred runner submission (ADR 0018): the creation intent and the pins taken before the agent ran.
    `alter table runner_tasks add column submit_mode text`,
    `alter table runner_tasks add column submit_base_requested text`,
    `alter table runner_tasks add column submit_base text`,
    `alter table runner_tasks add column submit_base_commit text`,
    `alter table runner_tasks add column submit_title text`,
    `alter table runner_schedules add column submit_base_requested text`,
    `alter table runner_schedules add column submit_title text`,
    `create table runner_submissions (
       id uuid primary key default gen_random_uuid(),
       org_id uuid not null references organizations (id),
       task_id uuid not null references runner_tasks (id),
       repo text not null,
       branch text not null,
       base text not null,
       base_commit text not null,
       commit text not null,
       title text not null,
       status text not null default 'checking',
       approval_id uuid,
       url text,
       error text not null default '',
       created_at timestamptz not null default now(),
       updated_at timestamptz not null default now(),
       finished_at timestamptz
     )`,
    `create unique index runner_submissions_task on runner_submissions (org_id, task_id)`,
    `alter table runner_submissions enable row level security`,
    `create policy org_isolation on runner_submissions to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, update on runner_submissions to kaelvik_app`,
  ],
  [
    // DingTalk interactive approval (ADR 0017): which DingTalk staff userId is which member.
    `alter table users add column dingtalk_user_id text`,
    `create unique index users_dingtalk_user_id on users (org_id, dingtalk_user_id) where dingtalk_user_id is not null`,
  ],
  [
    // Device key possession (ADR 0024): the public key a bound device proved
    // at sign-in; empty for devices registered before binding existed.
    `alter table devices add column public_key text not null default ''`,
  ],
  [
    // Session replay (ADR 0027): frames reach the control plane as plaintext
    // over TLS and are encrypted at rest here, one data key per conversation,
    // each wrapped by the server's key-encrypting key. Ciphertexts are base64
    // in text columns so both database drivers treat them identically. The
    // digest is of the plaintext frame: a re-uploaded batch is dropped by it,
    // and the same seq carrying a different digest is the fork alarm.
    `create table replay_keys (
       org_id uuid not null,
       conversation text not null,
       wrapped_dek text not null,
       created_by text not null,
       created_at timestamptz not null default now(),
       primary key (org_id, conversation)
     )`,
    `alter table replay_keys enable row level security`,
    `create policy org_isolation on replay_keys to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert on replay_keys to kaelvik_app`,
    `create table replay_frames (
       org_id uuid not null,
       conversation text not null,
       seq bigint not null,
       kind text not null,
       digest text not null,
       nonce text not null,
       ciphertext text not null,
       uploaded_by text not null,
       received_at timestamptz not null default now(),
       primary key (org_id, conversation, seq)
     )`,
    `alter table replay_frames enable row level security`,
    `create policy org_isolation on replay_frames to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    // No delete for the application role: retention prunes through the owner,
    // so a request path can never erase the record of what happened.
    `grant select, insert on replay_frames to kaelvik_app`,
  ],
  [
    // Replay permission routing (ADR 0027 slice 3): the repository the
    // conversation's workspace is, so a maintainer of it may watch. Empty
    // when the workspace is no repository - then only the owner and org
    // administrators may watch.
    `alter table replay_keys add column project text not null default ''`,
  ],
  [
    // Read-only share links of a replay (ADR 0062). Only the SHA-256 of the
    // link's secret rests here, so the table alone opens nothing. Rows are
    // never deleted by a request: revoking stamps them, and the application
    // role may change nothing else, so the record of who shared what stays.
    `create table replay_shares (
       org_id uuid not null,
       id uuid not null,
       token_hash text not null unique,
       conversation text not null,
       created_by text not null,
       audience text not null default '',
       full_content boolean not null default false,
       note text not null default '',
       expires_at timestamptz not null,
       revoked_at timestamptz,
       revoked_by text,
       created_at timestamptz not null default now(),
       primary key (org_id, id)
     )`,
    `alter table replay_shares enable row level security`,
    `create policy org_isolation on replay_shares to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert on replay_shares to kaelvik_app`,
    `grant update (revoked_at, revoked_by) on replay_shares to kaelvik_app`,
  ],
  [
    // Runner task assignment (ADR 0066): the member asked to shepherd the
    // task. Metadata only; it neither raises the assignee's project role nor
    // by itself lets them approve a submission.
    `alter table runner_tasks add column assignee_id uuid`,
    `alter table runner_tasks add column assignee_login text`,
  ],
  [
    // Assigned approval routing (ADR 0067). The assignee is a routing input,
    // not a grant: direct decisions still require administrator or maintainer
    // authority, while other assignees may only record a recommendation. The
    // task assignee constraint completes ADR 0066's member reference.
    `alter table runner_tasks add constraint runner_tasks_assignee_user foreign key (assignee_id) references users (id)`,
    `alter table approvals add column assignee_id uuid references users (id)`,
    `alter table approvals add column suggested_by uuid references users (id)`,
    `alter table approvals add column suggested_at timestamptz`,
  ],
  [
    // Custom roles and grants (ADR 0081): a role is a named bundle of
    // capabilities, flattened at definition time; a grant attaches a role to
    // a member, standing or until expires_at. Grants are stamped revoked,
    // never updated; deleting a role removes its grants so the capability
    // source cannot outlive the definition. The audit chain, not these rows,
    // is the evidence of who held what when.
    `create table org_roles (
       org_id uuid not null,
       id uuid not null default gen_random_uuid(),
       name text not null,
       based_on text not null default '',
       capabilities text[] not null,
       created_by text not null,
       created_at timestamptz not null default now(),
       updated_at timestamptz not null default now(),
       primary key (org_id, id)
     )`,
    `create unique index org_roles_name on org_roles (org_id, name)`,
    `alter table org_roles enable row level security`,
    `create policy org_isolation on org_roles to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, delete on org_roles to kaelvik_app`,
    `grant update (name, based_on, capabilities, updated_at) on org_roles to kaelvik_app`,
    `create table user_grants (
       org_id uuid not null,
       id uuid not null default gen_random_uuid(),
       user_id uuid not null references users (id),
       role_id uuid not null,
       expires_at timestamptz,
       note text not null default '',
       granted_by text not null,
       created_at timestamptz not null default now(),
       revoked_at timestamptz,
       primary key (org_id, id),
       foreign key (org_id, role_id) references org_roles (org_id, id) on delete cascade
     )`,
    `alter table user_grants enable row level security`,
    `create policy org_isolation on user_grants to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert on user_grants to kaelvik_app`,
    `grant update (revoked_at) on user_grants to kaelvik_app`,
  ],
  [
    // Departments (FR-CS-01, FR-MG-05): a member's department names which
    // layer of published standards applies to them and which budget pool
    // their requests draw from; usage rows stamp it so the pool is one sum.
    `alter table users add column department text not null default ''`,
    `alter table model_usage add column department text not null default ''`,
    `alter table projects add column daily_tokens integer`,
  ],
  [
    // The knowledge base (FR-KB-02/03): org-scoped entries a member's agent
    // may search; scope columns are comma lists, empty means visible to all.
    `create table knowledge_docs (
       org_id uuid not null,
       id uuid not null default gen_random_uuid(),
       kind text not null default 'doc',
       title text not null,
       url text not null default '',
       body text not null,
       projects text not null default '',
       departments text not null default '',
       added_by text not null default '',
       created_at timestamptz not null default now(),
       primary key (org_id, id)
     )`,
    `alter table knowledge_docs enable row level security`,
    `create policy org_isolation on knowledge_docs to kaelvik_app using (org_id = ${ORG}) with check (org_id = ${ORG})`,
    `grant select, insert, delete on knowledge_docs to kaelvik_app`,
  ],
  [
    // CI watching and ticket origins (FR-GIT-05/06): a submission row
    // remembers the continuous-integration verdict on its pull request; a
    // fix task names the review head branch it keeps and the submission it
    // repairs; a ticket-started task names the ticket it writes back to.
    `alter table runner_tasks add column submit_head text`,
    `alter table runner_tasks add column fix_of uuid`,
    `alter table runner_tasks add column ticket_ref text not null default ''`,
    `alter table runner_tasks add column ticket_notified boolean not null default false`,
    `alter table runner_submissions add column ci_state text not null default ''`,
    `alter table runner_submissions add column ci_detail text not null default ''`,
    `alter table runner_submissions add column ci_checked_at timestamptz`,
  ],
  [
    // Prompt-cache billing: per-million read/write prices on the gateway's
    // models, and the write tokens a relayed request reported (Anthropic's
    // cache_creation). Unset prices bill cache tokens at input_price.
    `alter table org_models add column cache_read_price numeric not null default 0`,
    `alter table org_models add column cache_write_price numeric not null default 0`,
    `alter table model_usage add column cached_write_tokens integer not null default 0`,
  ],
  [
    // Local accounts for private / offline deployments: salted scrypt digest
    // on `users` (`provider = 'local'`), empty for SSO and directory accounts.
    `alter table users add column password_hash text not null default ''`,
  ],
  [
    `alter table runner_tasks add column verification text`,
    `alter table runner_tasks add column scheduled_for timestamptz`,
    `create unique index runner_tasks_trigger on runner_tasks (org_id, schedule_id, scheduled_for)
       where schedule_id is not null and scheduled_for is not null`,
    `alter table runner_tasks add column ticket_claimed_at timestamptz`,
    `alter table runner_tasks add column ticket_attempts integer not null default 0`,
    `create index runner_tasks_fix on runner_tasks (org_id, fix_of) where fix_of is not null`,
    `create index runner_submissions_branch on runner_submissions (org_id, repo, branch, created_at, id)
       where status = 'opened'`,
    `alter table runner_submissions add column broker_started_at timestamptz`,
    `alter table approvals add column submission_commit text`,
    `update approvals a set submission_commit = s.commit from runner_submissions s
       where a.org_id = s.org_id and a.id = s.approval_id and a.kind = 'runner-submit'
         and s.status in ('awaiting_approval', 'approved') and s.commit ~ '^[0-9a-f]{40}$'`,
    `update runner_submissions set broker_started_at = updated_at where status = 'pushing'`,
  ],
  [
    // The version survives release of a CI lease, so an expired HTTP response
    // cannot publish after a different worker has already recorded a verdict.
    `alter table runner_submissions add column ci_poll_version integer not null default 0`,
    `alter table runner_submissions add column ci_claimed_at timestamptz`,
    `alter table runner_tasks add column ticket_stage text not null default 'outcome'`,
    // Older installations acknowledged "opened" as the final outcome. Preserve
    // that delivery but allow the eventual CI verdict through with its own key.
    `update runner_tasks t set ticket_stage = 'opened-' || s.commit, ticket_claimed_at = null
       from runner_submissions s where t.org_id = s.org_id and t.id = s.task_id
       and t.ticket_ref <> '' and t.ticket_notified and s.status = 'opened'`,
    `create index runner_tasks_ticket on runner_tasks (org_id, finished_at)
       where ticket_ref <> '' and status in ('done', 'failed', 'cancelled')`,
  ],
  [
    // Models that speak the Messages protocol are relayed at /v1/llm/messages;
    // everything without the mark is chat completions, as before.
    `alter table org_models add column protocol text not null default 'openai'`,
  ],
];
