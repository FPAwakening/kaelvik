import { createHash, randomBytes } from "node:crypto";

/** Who an identity source says someone is. */
export interface Identity {
  /** The source's own stable identifier for the person; survives renames. */
  externalId: string;
  /** The name they sign in with. */
  login: string;
  /** The name to display. */
  name: string;
}

/** What to show the person so they can approve the sign-in on another screen. */
export interface DeviceStart {
  /** Secret that redeems the sign-in. Stays on the server. */
  deviceCode: string;
  /** Short code the person types at `verificationUri`. */
  userCode: string;
  verificationUri: string;
  /** Seconds to wait between polls. */
  interval: number;
  /** Seconds until the codes stop working. */
  expiresIn: number;
}

/** An organization a signing-in person may land in (ADR 0079). */
export interface OrgChoice {
  id: string;
  slug: string;
  name: string;
}

export type DevicePoll =
  | { status: "pending" }
  /** The source wants polls further apart. */
  | { status: "slow_down" }
  /** The person refused or the codes ran out. */
  | { status: "failed"; reason: string }
  /** `org` is set when the person picked an organization at sign-in (ADR 0079). */
  | { status: "ok"; identity: Identity; org?: string };

/**
 * A place people sign in. The rest of the server depends only on this, so
 * adding another source means adding another implementation.
 */
export interface IdentityProvider {
  /** Short name stored with each user, e.g. "github". */
  readonly name: string;
  start(): Promise<DeviceStart>;
  poll(deviceCode: string): Promise<DevicePoll>;
}

export interface GitHubOptions {
  clientId: string;
  /** Where people sign in: https://github.com, or a GitHub Enterprise Server address. */
  webUrl: string;
  /** Its API: https://api.github.com, or `<server>/api/v3`. */
  apiUrl: string;
  fetch?: typeof fetch;
}

/**
 * Sign-in with GitHub through the device flow. The server runs the whole
 * exchange, so the access token GitHub issues is known to belong to this
 * application, is used once to ask who signed in, and is then dropped.
 */
export class GitHubIdentity implements IdentityProvider {
  readonly name = "github";
  readonly #options: GitHubOptions;
  readonly #fetch: typeof fetch;

  constructor(options: GitHubOptions) {
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
  }

  async #post(path: string, fields: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await this.#fetch(`${this.#options.webUrl}${path}`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(`GitHub answered ${response.status}`);
    }
    return (await response.json()) as Record<string, unknown>;
  }

  async start(): Promise<DeviceStart> {
    const body = await this.#post("/login/device/code", {
      client_id: this.#options.clientId,
      scope: "read:user",
    });
    if (typeof body.device_code !== "string" || typeof body.user_code !== "string") {
      throw new Error(
        `GitHub refused to start a sign-in: ${String(body.error ?? "no codes returned")}`,
      );
    }
    return {
      deviceCode: body.device_code,
      userCode: body.user_code,
      verificationUri: String(body.verification_uri ?? `${this.#options.webUrl}/login/device`),
      interval: Number(body.interval ?? 5),
      expiresIn: Number(body.expires_in ?? 900),
    };
  }

  async poll(deviceCode: string): Promise<DevicePoll> {
    const body = await this.#post("/login/oauth/access_token", {
      client_id: this.#options.clientId,
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    if (typeof body.access_token !== "string") {
      if (body.error === "authorization_pending") return { status: "pending" };
      if (body.error === "slow_down") return { status: "slow_down" };
      return { status: "failed", reason: String(body.error ?? "unknown") };
    }
    const response = await this.#fetch(`${this.#options.apiUrl}/user`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${body.access_token}`,
      },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(`GitHub answered ${response.status} when asked who signed in`);
    }
    const user = (await response.json()) as { id?: number; login?: string; name?: string | null };
    if (typeof user.id !== "number" || typeof user.login !== "string") {
      throw new Error("GitHub did not say who signed in");
    }
    return {
      status: "ok",
      identity: { externalId: String(user.id), login: user.login, name: user.name || user.login },
    };
  }
}

export interface OidcOptions {
  /** The issuer address: discovery is read from `<issuer>/.well-known/openid-configuration`. */
  issuer: string;
  clientId: string;
  /** With a secret the client is confidential; without one the exchange uses PKCE instead. */
  clientSecret?: string;
  /** The callback address registered at the provider: `<server>/v1/auth/oidc/callback`. */
  redirectUri: string;
  /** Default "openid profile". */
  scopes: string;
  /** The provider name stored with each user, e.g. "oidc" or "keycloak". */
  name: string;
  /**
   * The claim used as the user's stable external id, default `sub`. Set this
   * when directory provisioning keys users by another provider claim (for
   * example Entra's `oid`) so provisioning and sign-in correlate the same person.
   */
  externalIdClaim?: string;
  /**
   * The organizations an identity already belongs to (ADR 0079). When more
   * than one answers, the callback holds the sign-in for an organization
   * choice instead of finishing it.
   */
  orgsFor?: (identity: Identity) => Promise<OrgChoice[]>;
  fetch?: typeof fetch;
}

interface OidcEndpoints {
  authorization: string;
  token: string;
  userinfo?: string;
}

/**
 * What the OIDC callback leaves for the browser: `confirm` asks for the code
 * shown on the initiating device; `done` covers the failures, whose reason the
 * device's next poll reports.
 */
export type OidcCallbackOutcome = { status: "done" } | { status: "confirm" };

/** What entering the confirmation code leads to. */
export type OidcConfirmOutcome =
  | { status: "done" }
  | { status: "choose_org"; orgs: OrgChoice[] }
  /** The code did not match; `left` counts the attempts remaining before the sign-in dies. */
  | { status: "wrong"; left: number }
  | { status: "failed"; reason: string };

interface OidcPending {
  verifier: string;
  expiresAt: number;
  /**
   * The code shown on the device that started this sign-in, which the person
   * types on the completion page. Without it the authorization link alone
   * would sign in whoever opens it — an attacker starting a sign-in on their
   * own machine could hand the link to a colleague and land the session on
   * the attacker's desktop. The initiating device is the only place the code
   * appears, so only the person who started the sign-in can complete it.
   */
  confirmation: string;
  /** Wrong confirmation codes tried; the sign-in dies after a handful. */
  attempts: number;
  /** Set once the completion page produced the right confirmation code. */
  confirmed: boolean;
  /** The identity the callback proved, parked while confirmation and an organization choice are outstanding. */
  identity?: Identity;
  /** The organizations the person may pick between; set alongside `identity`. */
  orgs?: OrgChoice[];
  /** Filled once confirmation (and any organization choice) settles: "ok" or the refusal reason. */
  result?:
    | { status: "ok"; identity: Identity; org?: string }
    | { status: "failed"; reason: string };
}

/** Human-typable confirmation codes: no digits or letters that pair up visually. */
const CONFIRMATION_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
/** Wrong codes a single sign-in tolerates before it dies. */
const CONFIRMATION_ATTEMPTS = 5;

function confirmationCode(): string {
  const bytes = randomBytes(8);
  let raw = "";
  for (const byte of bytes) raw += CONFIRMATION_ALPHABET[byte % CONFIRMATION_ALPHABET.length];
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
}

/** Confirmation codes compare digit for digit, however the person spaced them. */
function normalizeConfirmation(given: string): string {
  return given.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

const base64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

/**
 * Sign-in with a generic OpenID Connect provider through the authorization
 * code flow. The person approves in their browser; the provider calls this
 * server's callback, which redeems the code and leaves the identity waiting
 * under `state` — the desktop's polls pick it up exactly as with a device
 * flow, so the rest of the server does not care which shape the source has.
 */
export class OidcIdentity implements IdentityProvider {
  readonly name: string;
  readonly #options: OidcOptions;
  readonly #fetch: typeof fetch;
  /** Sign-ins in flight, keyed by the state given to the provider and used as the poll's device code. */
  readonly #pending = new Map<string, OidcPending>();
  #endpoints: Promise<OidcEndpoints> | undefined;

  constructor(options: OidcOptions) {
    if (
      options.externalIdClaim !== undefined &&
      !/^[A-Za-z][A-Za-z0-9_-]{0,60}$/.test(options.externalIdClaim)
    ) {
      throw new Error("OIDC external id claim is not a valid claim name");
    }
    this.name = options.name;
    this.#options = options;
    this.#fetch = options.fetch ?? fetch;
  }

  /** The provider's endpoints, discovered once. */
  #discover(): Promise<OidcEndpoints> {
    if (this.#endpoints === undefined) {
      const discovered = (async (): Promise<OidcEndpoints> => {
        const response = await this.#fetch(
          `${this.#options.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`,
          { signal: AbortSignal.timeout(15_000) },
        );
        if (!response.ok) throw new Error(`OIDC discovery answered ${response.status}`);
        const body = (await response.json()) as Record<string, unknown>;
        if (
          typeof body.authorization_endpoint !== "string" ||
          typeof body.token_endpoint !== "string"
        ) {
          throw new Error("OIDC discovery document has no authorization or token endpoint");
        }
        return {
          authorization: body.authorization_endpoint,
          token: body.token_endpoint,
          ...(typeof body.userinfo_endpoint === "string"
            ? { userinfo: body.userinfo_endpoint }
            : {}),
        };
      })();
      // A failure is not kept: the next attempt tries discovery again.
      discovered.catch(() => {
        if (this.#endpoints === discovered) this.#endpoints = undefined;
      });
      this.#endpoints = discovered;
    }
    return this.#endpoints;
  }

  async start(): Promise<DeviceStart> {
    const endpoints = await this.#discover();
    const state = randomBytes(24).toString("hex");
    const verifier = base64url(randomBytes(32));
    const query = new URLSearchParams({
      response_type: "code",
      client_id: this.#options.clientId,
      redirect_uri: this.#options.redirectUri,
      scope: this.#options.scopes,
      state,
    });
    if (this.#options.clientSecret === undefined) {
      // A public client keeps nothing it could leak: the proof travels with the redirect.
      query.set("code_challenge_method", "S256");
      query.set("code_challenge", base64url(createHash("sha256").update(verifier).digest()));
    }
    const confirmation = confirmationCode();
    this.#pending.set(state, {
      verifier,
      expiresAt: Date.now() + 600_000,
      confirmation,
      attempts: 0,
      confirmed: false,
    });
    for (const [key, pending] of this.#pending) {
      if (pending.expiresAt <= Date.now()) this.#pending.delete(key);
    }
    return {
      deviceCode: state,
      userCode: confirmation,
      verificationUri: `${endpoints.authorization}?${query.toString()}`,
      interval: 2,
      expiresIn: 600,
    };
  }

  /** The provider said no: the pending sign-in ends at once instead of running out its clock. */
  refuse(state: string, reason: string): void {
    const pending = this.#pending.get(state);
    if (pending !== undefined) pending.result = { status: "failed", reason };
  }

  /** What the provider's redirect lands on: redeems the code and parks the identity under `state`. */
  async callback(code: string, state: string): Promise<OidcCallbackOutcome> {
    const pending = this.#pending.get(state);
    if (pending === undefined || pending.expiresAt <= Date.now()) {
      throw new Error("This sign-in is not waiting for an answer or has expired.");
    }
    const fields: Record<string, string> = {
      grant_type: "authorization_code",
      code,
      redirect_uri: this.#options.redirectUri,
      client_id: this.#options.clientId,
    };
    if (this.#options.clientSecret !== undefined) fields.client_secret = this.#options.clientSecret;
    else fields.code_verifier = pending.verifier;
    const response = await this.#fetch((await this.#discover()).token, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(fields).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await response.json()) as Record<string, unknown>;
    if (!response.ok || typeof body.error === "string") {
      pending.result = {
        status: "failed",
        reason: String(body.error_description ?? body.error ?? `token exchange ${response.status}`),
      };
      return { status: "done" };
    }
    const identity = await this.#who(body);
    // The identity is parked, never released here: the session only completes
    // once the browser types the confirmation code shown on the initiating
    // device. More than one organization holding this identity also makes
    // landing implicit a wrong guess, so the browser picks after confirming
    // (ADR 0079).
    const orgs = (await this.#options.orgsFor?.(identity)) ?? [];
    pending.identity = identity;
    if (orgs.length > 1) pending.orgs = orgs;
    return { status: "confirm" };
  }

  /**
   * The completion page's confirmation code. Only the device that started the
   * sign-in shows it, so a correct entry proves the person in the browser is
   * the person who asked to sign in — a forwarded authorization link alone
   * cannot complete anything. Wrong codes are tolerated a handful of times
   * before the sign-in dies.
   */
  confirm(state: string, code: string): OidcConfirmOutcome {
    const pending = this.#pending.get(state);
    if (pending === undefined || pending.expiresAt <= Date.now()) {
      return { status: "failed", reason: "expired" };
    }
    if (pending.result !== undefined || pending.identity === undefined) {
      return { status: "failed", reason: "This sign-in is not waiting for a confirmation code." };
    }
    if (normalizeConfirmation(code) !== normalizeConfirmation(pending.confirmation)) {
      pending.attempts += 1;
      if (pending.attempts >= CONFIRMATION_ATTEMPTS) {
        pending.result = { status: "failed", reason: "too many wrong confirmation codes" };
        return { status: "failed", reason: "too many wrong confirmation codes" };
      }
      return { status: "wrong", left: CONFIRMATION_ATTEMPTS - pending.attempts };
    }
    pending.confirmed = true;
    if (pending.orgs !== undefined) return { status: "choose_org", orgs: pending.orgs };
    pending.result = { status: "ok", identity: pending.identity };
    return { status: "done" };
  }

  /**
   * The browser picked the organization a multi-organization sign-in lands
   * in (ADR 0079). Refuses anything but the organizations offered.
   */
  chooseOrg(state: string, org: string): boolean {
    const pending = this.#pending.get(state);
    if (
      pending === undefined ||
      pending.identity === undefined ||
      pending.orgs === undefined ||
      !pending.confirmed ||
      pending.expiresAt <= Date.now() ||
      pending.orgs.every((entry) => entry.id !== org)
    ) {
      return false;
    }
    pending.result = { status: "ok", identity: pending.identity, org };
    return true;
  }

  /** Who the provider says signed in: userinfo first, the id token's own claims otherwise. */
  async #who(body: Record<string, unknown>): Promise<Identity> {
    const endpoints = await this.#discover();
    let claims: Record<string, unknown> | undefined;
    if (endpoints.userinfo !== undefined && typeof body.access_token === "string") {
      const response = await this.#fetch(endpoints.userinfo, {
        headers: { authorization: `Bearer ${body.access_token}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (response.ok) claims = (await response.json()) as Record<string, unknown>;
    }
    // The id token arrived over the authenticated back-channel, so its claims may be read directly.
    if (claims === undefined && typeof body.id_token === "string") {
      const middle = body.id_token.split(".")[1];
      if (middle !== undefined) {
        claims = JSON.parse(Buffer.from(middle, "base64url").toString("utf8")) as Record<
          string,
          unknown
        >;
      }
    }
    const idClaim = this.#options.externalIdClaim ?? "sub";
    const externalId = claims?.[idClaim];
    if (claims === undefined || typeof externalId !== "string" || externalId === "") {
      throw new Error(`the provider did not say who signed in: no ${idClaim} claim`);
    }
    const login =
      typeof claims.preferred_username === "string" && claims.preferred_username !== ""
        ? claims.preferred_username
        : typeof claims.email === "string" && claims.email.includes("@")
          ? // The local part alone collides across domains; the mailbox does not.
            claims.email.toLowerCase()
          : externalId;
    const name =
      typeof claims.name === "string" && claims.name !== "" ? claims.name : String(login);
    return { externalId, login: String(login), name };
  }

  async poll(deviceCode: string): Promise<DevicePoll> {
    const pending = this.#pending.get(deviceCode);
    if (pending === undefined) return { status: "failed", reason: "expired" };
    if (pending.expiresAt <= Date.now()) {
      this.#pending.delete(deviceCode);
      return { status: "failed", reason: "expired" };
    }
    if (pending.result === undefined) return { status: "pending" };
    this.#pending.delete(deviceCode);
    return pending.result;
  }
}
