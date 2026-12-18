import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { verifyDeviceChallenge } from "@kaelvik/agent-runtime";
import type { AuthMethods, Invitation, Member, SessionUser } from "@kaelvik/protocol";
import { and, desc, eq, sql } from "drizzle-orm";
import { type Admission, AdmissionRefused } from "./admission.js";
import { roleCapabilities } from "./capabilities.js";
import type { Config } from "./config.js";
import type { Database, Scoped } from "./database.js";
import type { Identity, IdentityProvider } from "./identity.js";
import { devices, invitations, policyVersions, runnerTasks, sessions, users } from "./schema.js";

const DAY = 86_400_000;

/** What a client says about the machine it runs on when it signs in. */
export interface DeviceInfo {
  key: string;
  name: string;
  /** The public key the key is a fingerprint of, and the signature over the sign-in handle (ADR 0024). */
  publicKey?: string;
  proof?: string;
  /** Set inside the service once the proof verifies; never taken from the wire. */
  boundPublicKey?: string;
}
/** Sign-ins in progress are few; a flood of them is someone probing. */
const MAX_PENDING = 500;
const LOGIN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/;

interface Pending {
  deviceCode: string;
  expiresAt: number;
}

export type SignIn =
  | { status: "pending" | "slow_down" }
  | {
      status: "failed";
      reason:
        | "expired"
        | "denied"
        | "not_allowed"
        | "disabled"
        | "device_revoked"
        | "device_unbound"
        | "org_ambiguous"
        | "admission_refused";
    }
  | { status: "ok"; token: string; expiresAt: number; user: SessionUser };

/** Why a change to the membership was not made. */
export class MembershipError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const digest = (token: string): string => createHash("sha256").update(token).digest("hex");
const deriveKey = promisify(scryptCb) as (
  password: string,
  salt: Buffer,
  keylen: number,
) => Promise<Buffer>;
const DUMMY_SALT = Buffer.alloc(16, 0x5a);
const LOCKOUT_WINDOW_MS = 5 * 60_000;
const MAX_AUTH_FAILURES = 6;

async function hashPassword(password: string): Promise<string> {
  if (typeof password !== "string" || password.length < 8 || password.length > 200) {
    throw new MembershipError("weak_password", "A password must be between 8 and 200 characters.");
  }
  const salt = randomBytes(16);
  const key = await deriveKey(password, salt, 64);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (
    parts.length !== 3 ||
    parts[0] !== "scrypt" ||
    parts[1]?.length !== 32 ||
    parts[2]?.length !== 128
  ) {
    await deriveKey(password.slice(0, 200), DUMMY_SALT, 64);
    return false;
  }
  const salt = Buffer.from(parts[1], "hex");
  const expected = Buffer.from(parts[2], "hex");
  const actual = await deriveKey(password.slice(0, 200), salt, 64);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * Signs people in through an identity provider, keeps their sessions, and
 * manages who belongs to the organization. A session token is random, handed
 * out once, and stored only as its hash, so reading the database does not let
 * anyone act as a user.
 */
export class AuthService {
  readonly #db: Database;
  readonly #provider: IdentityProvider | undefined;
  readonly #config: Pick<Config, "admins" | "members" | "sessionDays">;
  /** Sign-ins waiting for the person to approve them, by the handle given to the desktop. */
  readonly #pending = new Map<string, Pending>();
  /** Failed credential checks per key, to slow brute-force guessing without locking everyone out. */
  readonly #failures = new Map<string, { count: number; until: number }>();

  constructor(
    db: Database,
    provider: IdentityProvider | undefined,
    config: Pick<Config, "admins" | "members" | "sessionDays">,
    private readonly admission?: Admission,
  ) {
    this.#db = db;
    this.#provider = provider;
    this.#config = config;
  }

  get enabled(): boolean {
    return this.#provider !== undefined;
  }

  get providerName(): string | undefined {
    return this.#provider?.name;
  }

  /** Asserts `bucket` is not currently cooled down after repeated bad credentials. */
  checkRateLimit(bucket: string, now = Date.now()): void {
    const entry = this.#failures.get(bucket);
    if (entry === undefined) return;
    if (entry.until <= now) {
      this.#failures.delete(bucket);
      return;
    }
    if (entry.count >= MAX_AUTH_FAILURES) {
      throw new MembershipError(
        "rate_limited",
        "Too many failed sign-in attempts; wait a few minutes and try again.",
      );
    }
  }

  recordFailure(bucket: string, now = Date.now()): void {
    if (this.#failures.size >= 2000 && !this.#failures.has(bucket)) {
      for (const [key, entry] of this.#failures) {
        if (entry.until <= now) this.#failures.delete(key);
      }
      // Still full of live buckets: drop the one expiring soonest rather
      // than the attempt itself. A table crowded with stranger names must
      // never make this bucket's failures go uncounted.
      if (this.#failures.size >= 2000) {
        let soonest: string | undefined;
        let soonestUntil = Number.POSITIVE_INFINITY;
        for (const [key, entry] of this.#failures) {
          if (entry.until < soonestUntil) {
            soonest = key;
            soonestUntil = entry.until;
          }
        }
        if (soonest !== undefined) this.#failures.delete(soonest);
      }
    }
    const current = this.#failures.get(bucket);
    const active = current !== undefined && current.until > now ? current.count + 1 : 1;
    this.#failures.set(bucket, { count: active, until: now + LOCKOUT_WINDOW_MS });
  }

  clearFailures(bucket: string): void {
    this.#failures.delete(bucket);
  }

  /** Reports which sign-in channels the console should present. */
  async methods(org = this.#db.defaultOrg): Promise<AuthMethods> {
    const hasLocalUsers = await this.#db.within(org, async (db) => {
      const result = (await db.execute(
        sql`select exists(select 1 from users where provider = 'local' and status = 'active') as present`,
      )) as unknown as { rows: { present: boolean }[] };
      return result.rows[0]?.present === true;
    });
    return {
      local: true,
      hasLocalUsers,
      sso: this.#provider === undefined ? null : { provider: this.#provider.name },
      emergencyToken: true,
    };
  }

  /** Authenticates a local username + password account and opens a session. */
  async signInWithPassword(
    rawLogin: string,
    password: string,
    now = Date.now(),
    device?: DeviceInfo,
  ): Promise<
    | { status: "ok"; token: string; expiresAt: number; user: SessionUser; org: string }
    | {
        status: "failed";
        reason: "invalid_credentials" | "disabled" | "device_unbound" | "device_revoked";
      }
  > {
    const login = rawLogin.trim().toLowerCase();
    const bucket = `pwd:${login}`;
    this.checkRateLimit(bucket, now);
    const homes = LOGIN.test(login) ? await this.#db.orgsForMember("local", login) : [];
    const org = homes.length === 1 ? (homes[0]?.id ?? this.#db.defaultOrg) : this.#db.defaultOrg;
    const outcome = await this.#db.within(org, async (db) => {
      const [user] = LOGIN.test(login)
        ? await db
            .select()
            .from(users)
            .where(and(eq(users.provider, "local"), eq(users.externalId, login)))
        : [];
      const valid = await verifyPassword(password, user?.passwordHash ?? "");
      if (!valid || user === undefined) {
        this.recordFailure(bucket, now);
        return { status: "failed" as const, reason: "invalid_credentials" as const };
      }
      this.clearFailures(bucket);
      if (user.status !== "active") {
        return { status: "failed" as const, reason: "disabled" as const };
      }
      const configuredAdmin = this.#config.admins.includes(login);
      if (!configuredAdmin) {
        const [latest] = await db
          .select({ content: policyVersions.content })
          .from(policyVersions)
          .orderBy(desc(policyVersions.version))
          .limit(1);
        const content = latest === undefined ? {} : (JSON.parse(latest.content) as object);
        const required =
          !Array.isArray(content) &&
          (content as { requireBoundDevices?: unknown }).requireBoundDevices === true;
        if (required && device?.boundPublicKey === undefined) {
          return { status: "failed" as const, reason: "device_unbound" as const };
        }
      }
      let deviceKey: string;
      try {
        deviceKey = await this.#register(db, org, user.id, device);
      } catch (error) {
        if (error instanceof MembershipError) {
          return { status: "failed" as const, reason: "device_revoked" as const };
        }
        throw error;
      }
      const role = configuredAdmin || user.role === "admin" ? "admin" : "member";
      const token = randomBytes(32).toString("hex");
      const expiresAt = now + this.#config.sessionDays * DAY;
      await db.execute(
        sql`update users set role = ${role}, last_login_at = now() where id = ${user.id}`,
      );
      await db.insert(sessions).values({
        orgId: org,
        userId: user.id,
        tokenHash: digest(token),
        deviceKey,
        expiresAt: new Date(expiresAt),
      });
      return {
        status: "ok" as const,
        token,
        expiresAt,
        fallbackUser: {
          id: user.id,
          login: user.login,
          name: user.name,
          role: role as "admin" | "member",
          provider: "local",
          ...(user.department === "" ? {} : { department: user.department }),
          capabilities: [...roleCapabilities(role)],
        },
      };
    });
    if (outcome.status === "failed") return outcome;
    const resolved = await this.authenticate(outcome.token);
    const { org: _resolvedOrg, ...sessionUser } = resolved ?? {
      ...outcome.fallbackUser,
      org,
    };
    return {
      status: "ok",
      token: outcome.token,
      expiresAt: outcome.expiresAt,
      user: sessionUser,
      org,
    };
  }

  /** Begins a sign-in. The handle redeems it later; the provider's own secret never leaves the server. */
  async start(now: number): Promise<
    | {
        handle: string;
        userCode: string;
        verificationUri: string;
        interval: number;
        expiresIn: number;
      }
    | undefined
  > {
    if (this.#provider === undefined) return undefined;
    for (const [handle, pending] of this.#pending) {
      if (pending.expiresAt <= now) this.#pending.delete(handle);
    }
    if (this.#pending.size >= MAX_PENDING) {
      throw new Error("too many sign-ins in progress");
    }
    const started = await this.#provider.start();
    const handle = randomBytes(24).toString("hex");
    this.#pending.set(handle, {
      deviceCode: started.deviceCode,
      expiresAt: now + started.expiresIn * 1000,
    });
    return {
      handle,
      userCode: started.userCode,
      verificationUri: started.verificationUri,
      interval: started.interval,
      expiresIn: started.expiresIn,
    };
  }

  /** Asks whether the person has approved the sign-in yet, and if so opens a session. */
  async poll(handle: string, now: number, device?: DeviceInfo): Promise<SignIn> {
    const pending = this.#pending.get(handle);
    if (this.#provider === undefined || pending === undefined || pending.expiresAt <= now) {
      this.#pending.delete(handle);
      return { status: "failed", reason: "expired" };
    }
    const result = await this.#provider.poll(pending.deviceCode);
    if (result.status === "pending" || result.status === "slow_down") {
      return { status: result.status };
    }
    this.#pending.delete(handle);
    if (result.status === "failed") {
      return { status: "failed", reason: result.reason === "access_denied" ? "denied" : "expired" };
    }
    // Possession is proven against this sign-in's own handle: a copied proof
    // names another sign-in and never verifies, and a failed proof simply
    // leaves the device unbound rather than locked out (ADR 0024).
    if (
      device !== undefined &&
      typeof device.publicKey === "string" &&
      typeof device.proof === "string" &&
      verifyDeviceChallenge(device.key, device.publicKey, handle, device.proof)
    ) {
      device = { ...device, boundPublicKey: device.publicKey };
    }
    const org = await this.#resolveOrg(this.#provider.name, result.identity, result.org);
    if (typeof org !== "string") return org;
    return this.#open(org, this.#provider.name, result.identity, now, device);
  }

  /**
   * Which organization the sign-in lands in (ADR 0079): the one organization
   * holding this identity, the one the person picked when several do, or the
   * default organization for a first join. More than one without a choice is
   * refused — guessing wrong writes sessions and audit to the wrong tenant.
   */
  async #resolveOrg(
    provider: string,
    identity: Identity,
    chosen?: string,
  ): Promise<string | SignIn> {
    const homes = await this.#db.orgsForMember(provider, identity.externalId);
    if (chosen !== undefined) {
      return homes.some((entry) => entry.id === chosen)
        ? chosen
        : { status: "failed", reason: "org_ambiguous" };
    }
    if (homes.length === 0) return this.#db.defaultOrg;
    if (homes.length === 1) return homes[0]?.id ?? this.#db.defaultOrg;
    return { status: "failed", reason: "org_ambiguous" };
  }

  /**
   * Finds or creates the user for `identity` and opens a session for them.
   *
   * Someone may join if the server's configuration names them or an
   * administrator has invited them. Once they have joined, their role and
   * whether they may sign in are whatever the directory says, except that
   * people the configuration names as administrators always are: that is how
   * the first administrator exists and how access is recovered.
   */
  async #open(
    org: string,
    provider: string,
    identity: Identity,
    now: number,
    device?: DeviceInfo,
  ): Promise<SignIn> {
    const login = identity.login.toLowerCase();
    const configuredAdmin = this.#config.admins.includes(login);
    const token = randomBytes(32).toString("hex");
    const expiresAt = now + this.#config.sessionDays * DAY;
    return this.#db.within(org, async (db) => {
      const [known] = await db
        .select()
        .from(users)
        .where(and(eq(users.provider, provider), eq(users.externalId, identity.externalId)));
      let user = known;
      if (user === undefined) {
        const [invited] = await db
          .select()
          .from(invitations)
          .where(and(eq(invitations.provider, provider), eq(invitations.login, login)));
        if (!configuredAdmin && invited === undefined && !this.#config.members.includes(login)) {
          return { status: "failed", reason: "not_allowed" };
        }
        try {
          await this.admission?.assertAdmissible(db, org);
        } catch (error) {
          if (error instanceof AdmissionRefused)
            return { status: "failed", reason: "admission_refused" };
          throw error;
        }
        [user] = await db
          .insert(users)
          .values({
            orgId: org,
            provider,
            externalId: identity.externalId,
            login: identity.login,
            name: identity.name,
            role: configuredAdmin ? "admin" : (invited?.role ?? "member"),
          })
          .returning();
        // The invitation has done its work; the person is now in the directory.
        await db
          .delete(invitations)
          .where(and(eq(invitations.provider, provider), eq(invitations.login, login)));
      }
      if (user === undefined || user.status !== "active") {
        return { status: "failed", reason: "disabled" };
      }
      const role = configuredAdmin || user.role === "admin" ? "admin" : "member";
      await db.execute(
        sql`update users set login = ${identity.login}, name = ${identity.name}, role = ${role}, last_login_at = now() where id = ${user.id}`,
      );
      // Enforcement (ADR 0024): once the organization requires bound devices,
      // a sign-in without a proven key gets no session at all. People the
      // server configuration names as administrators are the recovery path,
      // the same way they are for membership itself.
      if (!configuredAdmin) {
        const [latest] = await db
          .select({ content: policyVersions.content })
          .from(policyVersions)
          .orderBy(desc(policyVersions.version))
          .limit(1);
        const content = latest === undefined ? {} : (JSON.parse(latest.content) as object);
        const required =
          !Array.isArray(content) &&
          (content as { requireBoundDevices?: unknown }).requireBoundDevices === true;
        if (required && device?.boundPublicKey === undefined) {
          return { status: "failed", reason: "device_unbound" };
        }
      }
      let deviceKey: string;
      try {
        deviceKey = await this.#register(db, org, user.id, device);
      } catch (error) {
        if (error instanceof MembershipError) return { status: "failed", reason: "device_revoked" };
        throw error;
      }
      await db.insert(sessions).values({
        orgId: org,
        userId: user.id,
        tokenHash: digest(token),
        deviceKey,
        expiresAt: new Date(expiresAt),
      });
      return {
        status: "ok",
        token,
        expiresAt,
        user: {
          id: user.id,
          login: identity.login,
          name: identity.name,
          role,
          provider,
          ...(user.department === "" ? {} : { department: user.department }),
          capabilities: [...roleCapabilities(role)],
        },
      };
    });
  }

  /**
   * Mints a short-lived session in `userId`'s name for one unattended runner
   * task. The session is bound to a device registered for the task alone, so
   * ending the task — or revoking that device — kills it without touching the
   * person's own sign-ins. Revoke with `signOut` when the task is over.
   */
  async mintTaskSession(
    org: string,
    userId: string,
    taskId: string,
    ttlMs: number,
  ): Promise<{ token: string; expiresAt: number }> {
    const token = randomBytes(32).toString("hex");
    const expiresAt = Date.now() + ttlMs;
    await this.#db.within(org, async (db) => {
      // Cancellation either wins this row before issuance, or it revokes
      // the newly committed session in the same transaction as cancellation.
      const [task] = await db
        .select({ id: runnerTasks.id })
        .from(runnerTasks)
        .where(
          and(
            eq(runnerTasks.id, taskId),
            eq(runnerTasks.creatorId, userId),
            eq(runnerTasks.status, "running"),
          ),
        )
        .for("update");
      if (!task) throw new Error("The runner task is no longer active.");
      const key = `runner-${taskId}`;
      const [existing] = await db.select().from(devices).where(eq(devices.key, key));
      if (existing === undefined) {
        await db.insert(devices).values({ orgId: org, userId, key, name: "Agent runner" });
      }
      await db.insert(sessions).values({
        orgId: org,
        userId,
        tokenHash: digest(token),
        deviceKey: key,
        expiresAt: new Date(expiresAt),
      });
    });
    return { token, expiresAt };
  }

  /** Who a token belongs to, if it is a live session of an active user. */
  async authenticate(
    token: string,
  ): Promise<(SessionUser & { org: string; deviceKey: string }) | undefined> {
    if (!/^[0-9a-f]{64}$/.test(token)) return undefined;
    return this.#db.findSession(digest(token));
  }

  /**
   * Registers the device `info` names for `userId` (or refreshes when it was
   * seen last) and returns its key. A revoked device may not sign back in.
   */
  async #register(db: Scoped, org: string, userId: string, info?: DeviceInfo): Promise<string> {
    if (info === undefined) return "";
    const bound = info.boundPublicKey ?? "";
    const [device] = await db.select().from(devices).where(eq(devices.key, info.key));
    if (device === undefined) {
      await db
        .insert(devices)
        .values({ orgId: org, userId, key: info.key, name: info.name, publicKey: bound });
      return info.key;
    }
    if (device.revokedAt !== null) {
      throw new MembershipError("device_revoked", "This device has been revoked.");
    }
    // A proven key refreshes the binding; a sign-in without proof never clears one.
    await db.execute(
      sql`update devices set user_id = ${userId}, name = ${info.name}, last_seen_at = now(),
          public_key = case when ${bound} <> '' then ${bound} else public_key end
          where key = ${info.key}`,
    );
    return info.key;
  }

  /** Every registered device and who uses it, for the console. */
  async devicesList(
    org: string,
  ): Promise<
    { id: string; key: string; name: string; login: string; lastSeenAt: number; bound: boolean }[]
  > {
    return this.#db.within(org, async (db) => {
      const result = (await db.execute(
        sql`select d.id, d.key, d.name, u.login, d.last_seen_at, d.public_key
            from devices d join users u on u.id = d.user_id
            where d.revoked_at is null order by d.last_seen_at desc`,
      )) as unknown as {
        rows: {
          id: string;
          key: string;
          name: string;
          login: string;
          last_seen_at: string;
          public_key: string;
        }[];
      };
      return result.rows.map((row) => ({
        id: row.id,
        key: row.key,
        name: row.name,
        login: row.login,
        lastSeenAt: new Date(row.last_seen_at).getTime(),
        // A device with a proven public key is bound; anything else registered
        // before ADR 0024 or without proof and is only self-described.
        bound: row.public_key !== "",
      }));
    });
  }

  /**
   * Revokes a device: its sessions die at once and it may not sign back in.
   * Returns its owner's name for the record.
   */
  async revokeDevice(org: string, id: string): Promise<string> {
    if (!/^[0-9a-f-]{36}$/.test(id)) {
      throw new MembershipError("no_such_device", "No such device.");
    }
    return this.#db.within(org, async (db) => {
      const [device] = await db.select().from(devices).where(eq(devices.id, id));
      if (device === undefined || device.revokedAt !== null) {
        throw new MembershipError("no_such_device", "No such device.");
      }
      await db.execute(sql`update devices set revoked_at = now() where id = ${id}`);
      await db.execute(
        sql`update sessions set revoked_at = now() where device_key = ${device.key} and revoked_at is null`,
      );
      const [owner] = await db.select().from(users).where(eq(users.id, device.userId));
      return `${owner?.login ?? "?"}:${device.name}`;
    });
  }

  /** Ends the session a token belongs to. */
  async signOut(org: string, token: string): Promise<void> {
    await this.#db.within(org, (db) =>
      db.execute(sql`update sessions set revoked_at = now() where token_hash = ${digest(token)}`),
    );
  }

  /** Everyone in the directory, and everyone invited but not yet signed in. */
  members(org: string): Promise<{ members: Member[]; invitations: Invitation[] }> {
    return this.#db.within(org, async (db) => {
      const people = await db.select().from(users).orderBy(users.login);
      const invited = await db.select().from(invitations).orderBy(invitations.login);
      return {
        members: people.map((user) => ({
          id: user.id,
          login: user.login,
          name: user.name,
          role: user.role === "admin" ? "admin" : "member",
          status: user.status === "active" ? "active" : "disabled",
          provider: user.provider,
          createdAt: user.createdAt.getTime(),
          lastLoginAt: user.lastLoginAt?.getTime() ?? null,
          ...(user.department === "" ? {} : { department: user.department }),
          ...(user.feishuOpenId === null ? {} : { feishuOpenId: user.feishuOpenId }),
          ...(user.wecomUserId === null ? {} : { wecomUserId: user.wecomUserId }),
          ...(user.dingtalkUserId === null ? {} : { dingtalkUserId: user.dingtalkUserId }),
          // Named in the server's configuration: always an administrator, whatever is set here.
          pinned: this.#config.admins.includes(user.login.toLowerCase()),
        })),
        invitations: invited.map((invitation) => ({
          login: invitation.login,
          role: invitation.role === "admin" ? "admin" : "member",
          invitedBy: invitation.invitedBy,
          createdAt: invitation.createdAt.getTime(),
        })),
      };
    });
  }

  /** Lets the person with this sign-in name join, with this role, the first time they sign in. */
  async invite(org: string, login: string, role: "admin" | "member", by: string): Promise<void> {
    const name = login.trim().toLowerCase();
    if (!LOGIN.test(name)) {
      throw new MembershipError("invalid_login", "That is not a valid sign-in name.");
    }
    const provider = this.#provider?.name ?? "github";
    await this.#db.within(org, async (db) => {
      const [existing] = await db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.provider, provider), sql`lower(${users.login}) = ${name}`));
      if (existing !== undefined) {
        throw new MembershipError("already_member", "That person is already a member.");
      }
      await db
        .insert(invitations)
        .values({ orgId: org, provider, login: name, role, invitedBy: by })
        .onConflictDoUpdate({
          target: [invitations.orgId, invitations.provider, invitations.login],
          set: { role, invitedBy: by },
        });
    });
  }

  async uninvite(org: string, login: string): Promise<void> {
    await this.#db.within(org, (db) =>
      db.delete(invitations).where(eq(invitations.login, login.trim().toLowerCase())),
    );
  }

  /**
   * Creates a local username + password account directly in the directory,
   * being admitted and dropping any matching pending invitation.
   */
  async createLocalAccount(
    org: string,
    input: {
      login: string;
      name?: string;
      password: string;
      role: "admin" | "member";
      department?: string;
    },
  ): Promise<Member> {
    const cleanLogin = input.login.trim().toLowerCase();
    if (!LOGIN.test(cleanLogin)) {
      throw new MembershipError("invalid_login", "That is not a valid sign-in name.");
    }
    const passwordHash = await hashPassword(input.password);
    const displayName = (input.name?.trim() || input.login.trim()).slice(0, 100);
    const department = (input.department ?? "").trim().slice(0, 100);
    return this.#db.within(org, async (db) => {
      const [existing] = await db
        .select({ id: users.id })
        .from(users)
        .where(sql`lower(${users.login}) = ${cleanLogin}`);
      if (existing !== undefined) {
        throw new MembershipError("already_member", "That sign-in name is already taken.");
      }
      try {
        await this.admission?.assertAdmissible(db, org);
      } catch (error) {
        if (error instanceof AdmissionRefused) {
          throw new MembershipError("admission_refused", error.message);
        }
        throw error;
      }
      const role = this.#config.admins.includes(cleanLogin) ? "admin" : input.role;
      const [created] = await db
        .insert(users)
        .values({
          orgId: org,
          provider: "local",
          externalId: cleanLogin,
          login: input.login.trim(),
          name: displayName,
          role,
          department,
          passwordHash,
        })
        .returning();
      if (created === undefined) {
        throw new Error("local account was not created");
      }
      await db.delete(invitations).where(eq(invitations.login, cleanLogin));
      return {
        id: created.id,
        login: created.login,
        name: created.name,
        role: created.role === "admin" ? "admin" : "member",
        status: "active",
        provider: "local",
        createdAt: created.createdAt.getTime(),
        lastLoginAt: null,
        ...(created.department === "" ? {} : { department: created.department }),
        pinned: this.#config.admins.includes(cleanLogin),
      };
    });
  }

  /** Replaces a local account's password and revokes its active sessions. */
  async resetLocalPassword(org: string, userId: string, newPassword: string): Promise<string> {
    if (!/^[0-9a-f-]{36}$/.test(userId)) {
      throw new MembershipError("no_such_member", "No such member.");
    }
    const passwordHash = await hashPassword(newPassword);
    return this.#db.within(org, async (db) => {
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (user === undefined) {
        throw new MembershipError("no_such_member", "No such member.");
      }
      if (user.provider !== "local") {
        throw new MembershipError(
          "not_local_account",
          "Only local accounts have passwords managed here.",
        );
      }
      await db.execute(sql`update users set password_hash = ${passwordHash} where id = ${userId}`);
      await this.revokeSessions(db, userId);
      return user.login;
    });
  }

  /** Lets a signed-in local user rotate their own password after proving the old one. */
  async changeOwnPassword(
    org: string,
    userId: string,
    currentPassword: string,
    newPassword: string,
    keepToken?: string,
  ): Promise<string> {
    const nextHash = await hashPassword(newPassword);
    return this.#db.within(org, async (db) => {
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (user === undefined || user.provider !== "local") {
        throw new MembershipError(
          "not_local_account",
          "Only local accounts have a password to change.",
        );
      }
      const valid = await verifyPassword(currentPassword, user.passwordHash);
      if (!valid) {
        throw new MembershipError("wrong_password", "The current password is incorrect.");
      }
      await db.execute(sql`update users set password_hash = ${nextHash} where id = ${userId}`);
      // A password changes because the old one may be out: every other
      // session ends here, as the administrative reset already does. The
      // session making the change survives — it just proved the password.
      await this.revokeSessions(db, userId, keepToken);
      return user.login;
    });
  }

  /**
   * Changes a member's role or whether they may sign in. Disabling ends all
   * their sessions at once. Returns the member's sign-in name.
   */
  async update(
    org: string,
    userId: string,
    change: {
      name?: string;
      role?: "admin" | "member";
      status?: "active" | "disabled";
      department?: string;
      feishuOpenId?: string | null;
      wecomUserId?: string | null;
      dingtalkUserId?: string | null;
    },
    actingUserId: string | undefined,
  ): Promise<string> {
    if (!/^[0-9a-f-]{36}$/.test(userId)) {
      throw new MembershipError("no_such_member", "No such member.");
    }
    return this.#db.within(org, async (db) => {
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (user === undefined) {
        throw new MembershipError("no_such_member", "No such member.");
      }
      // Registering one's own IM operator id grants nothing; the guard is
      // about roles and status, where self-service is a conflict of interest.
      if (userId === actingUserId && (change.role !== undefined || change.status !== undefined)) {
        throw new MembershipError(
          "own_account",
          "You cannot change your own role or disable yourself.",
        );
      }
      const pinned = this.#config.admins.includes(user.login.toLowerCase());
      if (pinned && (change.role === "member" || change.status === "disabled")) {
        throw new MembershipError(
          "configured_admin",
          "This administrator is named in the server's configuration and can only be changed there.",
        );
      }
      if (change.name !== undefined && change.name.trim() !== "") {
        await db.execute(
          sql`update users set name = ${change.name.trim().slice(0, 100)} where id = ${userId}`,
        );
      }
      if (change.department !== undefined) {
        await db.execute(
          sql`update users set department = ${change.department.trim()} where id = ${userId}`,
        );
      }
      if (change.feishuOpenId !== undefined) {
        await db.execute(
          sql`update users set feishu_open_id = ${change.feishuOpenId} where id = ${userId}`,
        );
      }
      if (change.wecomUserId !== undefined) {
        await db.execute(
          sql`update users set wecom_user_id = ${change.wecomUserId} where id = ${userId}`,
        );
      }
      if (change.dingtalkUserId !== undefined) {
        await db.execute(
          sql`update users set dingtalk_user_id = ${change.dingtalkUserId} where id = ${userId}`,
        );
      }
      if (change.role !== undefined) {
        await db.execute(sql`update users set role = ${change.role} where id = ${userId}`);
      }
      if (change.status === "active" && user.status !== "active") {
        try {
          await this.admission?.assertAdmissible(db, org);
        } catch (error) {
          if (error instanceof AdmissionRefused) {
            throw new MembershipError("admission_refused", error.message);
          }
          throw error;
        }
      }
      if (change.status !== undefined) {
        await db.execute(sql`update users set status = ${change.status} where id = ${userId}`);
        if (change.status === "disabled") await this.revokeSessions(db, userId);
      }
      return user.login;
    });
  }

  /** Ends every live session of a member at once: their next call is turned away. */
  async signOutUser(
    org: string,
    userId: string,
    actingUserId: string | undefined,
  ): Promise<string> {
    if (!/^[0-9a-f-]{36}$/.test(userId)) {
      throw new MembershipError("no_such_member", "No such member.");
    }
    return this.#db.within(org, async (db) => {
      const [user] = await db.select().from(users).where(eq(users.id, userId));
      if (user === undefined) {
        throw new MembershipError("no_such_member", "No such member.");
      }
      if (userId === actingUserId) {
        throw new MembershipError("own_account", "You cannot sign yourself out here.");
      }
      await this.revokeSessions(db, userId);
      return user.login;
    });
  }

  private async revokeSessions(db: Scoped, userId: string, keepToken?: string): Promise<void> {
    if (keepToken === undefined) {
      await db.execute(
        sql`update sessions set revoked_at = now() where user_id = ${userId} and revoked_at is null`,
      );
    } else {
      await db.execute(
        sql`update sessions set revoked_at = now() where user_id = ${userId} and revoked_at is null and token_hash <> ${digest(keepToken)}`,
      );
    }
  }
}
