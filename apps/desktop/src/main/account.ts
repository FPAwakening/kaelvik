import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { MessageKey } from "@kaelvik/i18n";
import type { DeviceSignIn, DeviceSignInResult, SessionUser } from "@kaelvik/protocol";
import { safeStorage } from "electron";
import type { AuthState } from "../shared.js";
import { type DeviceReport, deviceInfo, deviceProof } from "./device.js";
import { t } from "./i18n.js";
import { sealDurable } from "./sealing.js";

interface Stored {
  token: string;
  expiresAt: number;
  user: SessionUser;
}

const FAILURES = {
  expired: "main.login.expired",
  denied: "main.login.denied",
  not_allowed: "main.login.notAllowed",
  disabled: "main.login.disabled",
  device_revoked: "main.login.deviceRevoked",
  device_unbound: "main.login.deviceUnbound",
  org_ambiguous: "main.login.orgAmbiguous",
  admission_refused: "main.login.admission",
} satisfies Record<string, MessageKey>;

const wait = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((done) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      done();
    });
  });

/**
 * The person signed in on this desktop. The sign-in itself happens in their
 * browser; this only shows the code, waits, and keeps the resulting session
 * token encrypted with the operating system's credential store.
 */
export class Account {
  readonly #file: string;
  #device: DeviceReport | undefined;
  #url: string | undefined;
  readonly #changed: (state: AuthState) => void;
  #stored: Stored | undefined;
  #signIn: { userCode: string; verificationUri: string } | undefined;
  #error: string | undefined;
  #attempt: AbortController | undefined;

  constructor(file: string, serverUrl: string | undefined, changed: (state: AuthState) => void) {
    this.#file = file;
    this.#url = serverUrl?.replace(/\/+$/, "") || undefined;
    this.#changed = changed;
  }

  get state(): AuthState {
    return {
      available: this.#url !== undefined,
      ...(this.#stored === undefined ? {} : { user: this.#stored.user }),
      ...(this.#signIn === undefined ? {} : { signIn: this.#signIn }),
      ...(this.#error === undefined ? {} : { error: this.#error }),
    };
  }

  /** The control plane this account belongs to, while one is configured. */
  get url(): string | undefined {
    return this.#url;
  }

  /** The session token to present to the control plane, while signed in. */
  get token(): string | undefined {
    return this.#stored?.token;
  }

  get user(): SessionUser | undefined {
    return this.#stored?.user;
  }

  #notify(): void {
    this.#changed(this.state);
  }

  #request(path: string, init: RequestInit = {}): Promise<Response> {
    return fetch(`${this.#url}${path}`, { ...init, signal: AbortSignal.timeout(20_000) });
  }

  /**
   * Picks up the session kept from last time. If the server says it is no
   * longer valid it is dropped; if the server cannot be reached it is kept,
   * so working offline does not sign anyone out.
   */
  async restore(): Promise<void> {
    if (this.#url === undefined || !safeStorage.isEncryptionAvailable()) return;
    try {
      const stored = JSON.parse(safeStorage.decryptString(await readFile(this.#file))) as Stored;
      if (typeof stored.token !== "string" || stored.expiresAt <= Date.now()) return;
      this.#stored = stored;
    } catch {
      return;
    }
    try {
      const response = await this.#request("/v1/auth/me", {
        headers: { authorization: `Bearer ${this.#stored.token}` },
      });
      if (response.status === 401) {
        await this.forget();
      } else if (response.ok) {
        this.#stored = { ...this.#stored, user: (await response.json()) as SessionUser };
      }
    } catch {
      // Unreachable: keep the session.
    }
    this.#notify();
  }

  /**
   * Starts a sign-in and returns once there is a code to show. The outcome
   * arrives later through the change callback. `signedIn` runs after success.
   */
  async begin(signedIn: () => void): Promise<void> {
    if (this.#url === undefined) return;
    this.#attempt?.abort();
    const attempt = new AbortController();
    this.#attempt = attempt;
    this.#error = undefined;
    let started: DeviceSignIn;
    try {
      const response = await this.#request("/v1/auth/device/start", { method: "POST" });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { code?: string };
        throw new Error(
          body.code === "sign_in_disabled"
            ? t("main.login.noMethod")
            : t("main.control.status", { status: response.status }),
        );
      }
      started = (await response.json()) as DeviceSignIn;
    } catch (error) {
      this.#error = t("main.login.cannotStart", {
        detail: error instanceof Error ? error.message : String(error),
      });
      this.#notify();
      return;
    }
    this.#signIn = { userCode: started.userCode, verificationUri: started.verificationUri };
    this.#notify();
    void this.#wait(started, attempt.signal).then((outcome) => {
      if (attempt.signal.aborted) return;
      this.#signIn = undefined;
      if (typeof outcome === "string") {
        this.#error = outcome;
      }
      this.#notify();
      if (outcome === true) signedIn();
    });
  }

  /** This machine's identity for the control plane, loaded once. */
  async #machine(): Promise<{ key: string; name: string }> {
    this.#device ??= await deviceInfo(dirname(this.#file));
    return this.#device;
  }

  /** Polls until the sign-in is approved, fails, or is cancelled. Returns `true` or what went wrong. */
  async #wait(started: DeviceSignIn, signal: AbortSignal): Promise<true | string> {
    let interval = Math.max(1, started.interval) * 1000;
    const deadline = Date.now() + started.expiresIn * 1000;
    while (!signal.aborted && Date.now() < deadline) {
      await wait(interval, signal);
      if (signal.aborted) break;
      let result: DeviceSignInResult;
      try {
        const response = await this.#request("/v1/auth/device/poll", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            handle: started.handle,
            device: deviceProof(await this.#machine(), started.handle),
          }),
        });
        // A server or network hiccup is not an answer; keep waiting.
        if (!response.ok) continue;
        result = (await response.json()) as DeviceSignInResult;
      } catch {
        continue;
      }
      if (result.status === "failed") {
        const key = (FAILURES as Record<string, MessageKey>)[result.reason];
        return key === undefined ? t("main.login.failed") : t(key);
      }
      if (result.status !== "ok") {
        // Still waiting; the identity source may ask for polls further apart.
        if (result.status === "slow_down") interval += 5000;
        continue;
      }
      this.#stored = { token: result.token, expiresAt: result.expiresAt, user: result.user };
      await this.#save();
      return true;
    }
    return t(FAILURES.expired);
  }

  async #save(): Promise<void> {
    if (this.#stored === undefined || !safeStorage.isEncryptionAvailable()) return;
    await sealDurable();
    await mkdir(dirname(this.#file), { recursive: true });
    await writeFile(`${this.#file}.tmp`, safeStorage.encryptString(JSON.stringify(this.#stored)));
    await rename(`${this.#file}.tmp`, this.#file);
  }

  /** Stops waiting for a sign-in in progress. */
  cancel(): void {
    this.#attempt?.abort();
    this.#attempt = undefined;
    this.#signIn = undefined;
    this.#error = undefined;
    this.#notify();
  }

  /** Drops the session on this desktop without telling the server, e.g. after the server refused it. */
  /**
   * Points the account at another control plane, or at none. A session
   * belongs to the server that issued it, so it is dropped when the address changes.
   */
  async retarget(serverUrl: string | undefined): Promise<void> {
    const url = serverUrl?.replace(/\/+$/, "") || undefined;
    if (url === this.#url) return;
    this.#attempt?.abort();
    this.#signIn = undefined;
    this.#error = undefined;
    this.#url = url;
    await this.forget();
  }

  async forget(): Promise<void> {
    this.#stored = undefined;
    await rm(this.#file, { force: true });
    this.#notify();
  }

  /** Ends the session on the server, as far as it can be reached, and on this desktop. */
  async signOut(): Promise<void> {
    const token = this.#stored?.token;
    if (token !== undefined) {
      await this.#request("/v1/auth/logout", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      }).catch(() => undefined);
    }
    await this.forget();
  }
}
