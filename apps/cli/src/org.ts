/**
 * Joining an organization from the command line: `kaelvik login <server>` runs
 * the control plane's device sign-in (the same one the desktop uses), keeps
 * the session under ~/.kaelvik, and later runs talk to the organization's
 * model gateway and signed policy instead of a personal model key.
 */
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import {
  createDeviceIdentity,
  readDeviceIdentity,
  signDeviceChallenge,
} from "@kaelvik/agent-runtime";
import { t } from "./i18n.js";

export interface Credentials {
  server: string;
  token: string;
  expiresAt: number;
  user: { id: string; login: string; name: string; role: string };
  /** The organization's policy-signing public key, fetched at login; the core verifies bundles with it. */
  policyKey?: string;
}

const FILE = "credentials.json";

export function credentialsPath(home: string): string {
  return join(home, FILE);
}

/** The saved organization session, or undefined when there is none or it has run out. */
export function loadCredentials(home: string, now = Date.now()): Credentials | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(credentialsPath(home), "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const given = parsed as Partial<Credentials>;
  if (
    typeof given.server !== "string" ||
    typeof given.token !== "string" ||
    typeof given.expiresAt !== "number" ||
    typeof given.user !== "object" ||
    given.user === null
  ) {
    return undefined;
  }
  if (given.expiresAt <= now) return undefined;
  return { ...given, server: given.server.replace(/\/+$/, "") } as Credentials;
}

/** Writes beside the target and renames over it; only the owner may read the token afterwards. */
export function saveCredentials(home: string, credentials: Credentials): void {
  const path = credentialsPath(home);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(credentials), { mode: 0o600 });
  renameSync(temporary, path);
}

export function forgetCredentials(home: string): void {
  rmSync(credentialsPath(home), { force: true });
}

export interface DeviceReport {
  key: string;
  name: string;
  /** The public half of the device's keypair, when it has one (ADR 0024). */
  publicKey?: string;
  /** Never leaves the machine; only the signature of a sign-in handle does. */
  secretKey?: string;
}

/**
 * The stable identity this machine reports at sign-in, made once and kept
 * under `home`. Since ADR 0024 the identity is an Ed25519 keypair and the key
 * is the public key's fingerprint; a file from before then — a bare random
 * UUID anyone could copy — is upgraded in place, because nothing it named was
 * ever bound to this machine.
 */
export function deviceInfo(home: string): DeviceReport {
  const path = join(home, "device.json");
  try {
    const saved = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const identity = readDeviceIdentity(saved);
    if (identity !== undefined) {
      return { ...identity, name: `${hostname()} (${process.platform})` };
    }
  } catch {
    // Missing or unreadable: a fresh identity is made below.
  }
  const identity = createDeviceIdentity();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(
    path,
    JSON.stringify({
      key: identity.key,
      publicKey: identity.publicKey,
      secretKey: identity.secretKey,
    }),
    { mode: 0o600 },
  );
  return { ...identity, name: `${hostname()} (${process.platform})` };
}

/**
 * The key the core encrypts CLI conversations with. The random key itself is
 * wrapped in `conversations.key` under a key derived from this machine's
 * device secret; the device secret already guards the organization's session
 * tokens in the same owner-only home, while the wrapped file keeps the two
 * uses cryptographically separate. A file that exists but does not open is
 * never replaced: replacing it would strand every conversation written under it.
 */
export function conversationKey(home: string): string {
  const identity = deviceInfo(home);
  if (identity.secretKey === undefined) {
    throw new Error("this installation has no device secret to wrap the conversation key with");
  }
  const path = join(home, "conversations.key");
  const wrapping = createHash("sha256")
    .update("kaelvik cli conversation key\0")
    .update(Buffer.from(identity.secretKey, "base64url"))
    .digest();
  try {
    const [version, nonce, sealed] = readFileSync(path, "utf8").trim().split(".");
    if (version !== "v1" || nonce === undefined || sealed === undefined) {
      throw new Error("bad shape");
    }
    const body = Buffer.from(sealed, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", wrapping, Buffer.from(nonce, "base64url"));
    decipher.setAuthTag(body.subarray(body.length - 16));
    const key = Buffer.concat([
      decipher.update(body.subarray(0, body.length - 16)),
      decipher.final(),
    ]);
    if (key.length !== 32) throw new Error("bad key");
    return key.toString("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`the conversation key at ${path} cannot be opened`);
    }
  }

  const key = randomBytes(32);
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", wrapping, nonce);
  const sealed = Buffer.concat([cipher.update(key), cipher.final(), cipher.getAuthTag()]);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    // "wx": if another CLI made the key in the meantime, use that one rather
    // than replacing it and stranding what the other process writes.
    writeFileSync(path, `v1.${nonce.toString("base64url")}.${sealed.toString("base64url")}`, {
      mode: 0o600,
      flag: "wx",
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return conversationKey(home);
  }
  return key.toString("hex");
}

interface DeviceStart {
  handle: string;
  userCode: string;
  verificationUri: string;
  interval: number;
  expiresIn: number;
}

interface PollResult {
  status: "pending" | "slow_down" | "ok" | "failed";
  token?: string;
  expiresAt?: number;
  user?: Credentials["user"];
  reason?: string;
}

const post = async (server: string, path: string, body: unknown): Promise<Response> =>
  fetch(`${server.replace(/\/+$/, "")}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });

/**
 * Best-effort browser open; a headless box simply prints the address instead.
 * Awaited: exiting while the spawned handle is mid-close crashes libuv on Windows.
 */
function openBrowser(url: string): Promise<void> {
  return new Promise((resolve) => {
    // The address comes back from the server: it never passes through cmd,
    // where & would read as a command separator. rundll32 takes it as a plain
    // argument and hands it to the default browser.
    const [command, args] =
      process.platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : process.platform === "darwin"
          ? ["open", [url]]
          : ["xdg-open", [url]];
    let child: import("node:child_process").ChildProcess;
    try {
      child = spawn(command, args, { stdio: "ignore" });
    } catch {
      resolve();
      return;
    }
    // "close", not "exit": the spawn handle is still mid-close when "exit" fires,
    // and quitting then trips a libuv assertion on Windows.
    child.on("error", () => resolve());
    child.on("close", () => resolve());
    setTimeout(() => resolve(), 5_000).unref();
  });
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * Runs the device sign-in against `server`: prints the code and address,
 * waits for the person to approve, and returns the session the server issued.
 */
export async function signIn(
  server: string,
  fetchFn: typeof fetch = fetch,
  device?: DeviceReport,
): Promise<Credentials> {
  const base = server.replace(/\/+$/, "");
  const start = await fetchFn(`${base}/v1/auth/device/start`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
  });
  if (start.status === 404) throw new Error(t("cli.org.noIdp"));
  if (!start.ok) throw new Error(t("cli.org.startHttp", { status: start.status }));
  const started = (await start.json()) as DeviceStart;
  console.error(t("cli.org.openUrl", { url: started.verificationUri }));
  if (started.userCode !== "") console.error(t("cli.org.code", { code: started.userCode }));
  await openBrowser(started.verificationUri);

  let wait = Math.max(started.interval, 2) * 1000;
  const deadline = Date.now() + started.expiresIn * 1000;
  for (;;) {
    if (Date.now() > deadline) throw new Error(t("cli.org.timeout"));
    await sleep(wait);
    // The proof signs this sign-in's own handle, so a copied proof never
    // verifies against another sign-in; devices from before ADR 0024 have no
    // keypair and report as they always did.
    const report =
      device === undefined
        ? undefined
        : {
            key: device.key,
            name: device.name,
            ...(device.secretKey === undefined || device.publicKey === undefined
              ? {}
              : {
                  publicKey: device.publicKey,
                  proof: signDeviceChallenge(
                    {
                      key: device.key,
                      publicKey: device.publicKey,
                      secretKey: device.secretKey,
                    },
                    started.handle,
                  ),
                }),
          };
    const poll = await post(base, "/v1/auth/device/poll", {
      handle: started.handle,
      ...(report === undefined ? {} : { device: report }),
    });
    if (!poll.ok) throw new Error(t("cli.org.pollHttp", { status: poll.status }));
    const result = (await poll.json()) as PollResult;
    if (result.status === "slow_down") {
      wait += 5000;
      continue;
    }
    if (result.status === "pending") continue;
    if (result.status === "failed") {
      throw new Error(
        result.reason === "denied"
          ? t("cli.org.denied")
          : result.reason === "device_revoked"
            ? t("cli.org.revoked")
            : result.reason === "device_unbound"
              ? t("cli.org.unverified")
              : result.reason === "org_ambiguous"
                ? t("cli.org.orgAmbiguous")
                : result.reason === "admission_refused"
                  ? t("cli.org.admission")
                  : t("cli.org.timedOut"),
      );
    }
    if (result.token === undefined || result.user === undefined || result.expiresAt === undefined) {
      throw new Error(t("cli.org.incomplete"));
    }
    return {
      server: base,
      token: result.token,
      expiresAt: result.expiresAt,
      user: result.user,
      ...(await policyKey(base).catch(() => undefined)),
    };
  }
}

/** The organization's policy-signing public key — not a secret; the core checks bundles with it. */
async function policyKey(server: string): Promise<{ policyKey: string } | undefined> {
  const response = await fetch(`${server}/v1/policy/key`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) return undefined;
  const body = (await response.json()) as { publicKey?: unknown };
  return typeof body.publicKey === "string" ? { policyKey: body.publicKey } : undefined;
}

/** Ends the session on the server and locally; a dead token just removes the file. */
export async function signOut(credentials: Credentials, home: string): Promise<void> {
  try {
    await fetch(`${credentials.server}/v1/auth/logout`, {
      method: "POST",
      headers: { authorization: `Bearer ${credentials.token}` },
      signal: AbortSignal.timeout(10_000),
    });
  } finally {
    forgetCredentials(home);
  }
}

/** What the gateway offers this person, or undefined when it does not relay models for them. */
export async function gatewayInfo(
  credentials: Credentials,
  project: string | undefined,
): Promise<
  | {
      model?: string;
      contextTokens?: number;
      restricted?: boolean;
      embedding?: string;
      /** The wire protocol the preferred upstream speaks; absent means chat completions. */
      protocol?: "anthropic";
    }
  | undefined
> {
  const response = await fetch(`${credentials.server}/v1/llm/info`, {
    headers: {
      authorization: `Bearer ${credentials.token}`,
      ...(project === undefined || project === ""
        ? {}
        : { "x-kaelvik-project": project, "x-cirqua-project": project }),
    },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return undefined;
  const body = (await response.json()) as {
    enabled?: boolean;
    model?: string;
    contextTokens?: number;
    restricted?: boolean;
    embedding?: { model?: unknown };
    models?: { id?: unknown; protocol?: unknown }[];
  };
  const restricted = body.restricted === true;
  // The embedding model code search may use for this project (ADR 0030).
  const embedding =
    typeof body.embedding?.model === "string" ? { embedding: body.embedding.model } : {};
  if (body.enabled !== true || typeof body.model !== "string") {
    // A restricted project is answered even when nothing may relay it, so the
    // caller knows not to reach for a model of its own.
    return restricted ? { restricted: true, ...embedding } : undefined;
  }
  // The preferred model's own wire protocol, so a Messages-protocol upstream
  // is asked in it and keeps its native caching.
  const preferred = Array.isArray(body.models)
    ? body.models.find((item) => item.id === body.model)
    : undefined;
  return {
    model: body.model,
    contextTokens: Number(body.contextTokens) || 128_000,
    restricted,
    ...embedding,
    ...(preferred?.protocol === "anthropic" ? { protocol: "anthropic" as const } : {}),
  };
}

export interface Bundle {
  bundle: string;
  signature: string;
}

/** Mints the signed-in member's connector credential for one policy-declared server (ADR 0082). */
export async function mintConnectorToken(
  credentials: Credentials,
  server: string,
): Promise<{ token: string; expiresAt: number }> {
  const response = await fetch(`${credentials.server}/v1/connectors/tokens`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${credentials.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ server }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(t("cli.org.http", { status: response.status }));
  const body = (await response.json()) as { token?: unknown; expiresAt?: unknown };
  if (typeof body.token !== "string" || typeof body.expiresAt !== "number") {
    throw new Error(t("cli.org.http", { status: response.status }));
  }
  return { token: body.token, expiresAt: body.expiresAt };
}

/** The signed policy issued for this repository, or undefined when the server has none for it. */
export async function fetchBundle(
  credentials: Credentials,
  repository: string,
): Promise<Bundle | undefined> {
  const query = repository === "" ? "" : `?repo=${encodeURIComponent(repository)}`;
  const response = await fetch(`${credentials.server}/v1/policy/bundle${query}`, {
    headers: { authorization: `Bearer ${credentials.token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 404) return undefined;
  if (!response.ok) {
    throw new Error(
      response.status === 401 ? "signed_out" : t("cli.org.http", { status: response.status }),
    );
  }
  const body = (await response.json()) as Partial<Bundle>;
  if (typeof body.bundle !== "string" || typeof body.signature !== "string") {
    throw new Error(t("cli.org.badBundle"));
  }
  return { bundle: body.bundle, signature: body.signature };
}

const bundleFile = (home: string, repository: string) =>
  join(
    home,
    repository === "" ? "policy.json" : `policy.${repository.replace(/[^a-z0-9._-]/g, "_")}.json`,
  );

/** The bundle kept from the last fetch, for when the server cannot be reached. */
export function cachedBundle(home: string, repository: string): Bundle | undefined {
  try {
    const cached = JSON.parse(
      readFileSync(bundleFile(home, repository), "utf8"),
    ) as Partial<Bundle>;
    if (typeof cached.bundle !== "string" || typeof cached.signature !== "string") {
      return undefined;
    }
    return { bundle: cached.bundle, signature: cached.signature };
  } catch {
    return undefined;
  }
}

export function rememberBundle(home: string, repository: string, bundle: Bundle): void {
  const path = bundleFile(home, repository);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(bundle), { mode: 0o600 });
  renameSync(temporary, path);
}
