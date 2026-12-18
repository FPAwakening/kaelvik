import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SignedBundle } from "@kaelvik/protocol";
import { t } from "./i18n.js";

/** Nobody is signed in, or the server no longer accepts the session. */
export class SignedOut extends Error {
  constructor() {
    super(t("main.login.first"));
  }
}

interface Cached extends SignedBundle {
  /** The server's tag for this bundle, sent back so an unchanged policy is not downloaded again. */
  tag: string;
}

/**
 * Fetches the organization's signed policy from the control plane and keeps
 * the last one on disk for when the server cannot be reached. It only moves
 * the bytes: whether a bundle is trusted is decided by the security core.
 */
export class PolicySync {
  readonly #file: string;
  #url: string | undefined;
  readonly #token: () => string | undefined;
  #tag: string | undefined;
  /** The repository bundles are fetched for; empty for a workspace that is not one. */
  #repository = "";

  constructor(
    cacheFile: string,
    server: { url: string | undefined; token: () => string | undefined },
  ) {
    this.#file = cacheFile;
    this.#url = server.url?.replace(/\/+$/, "");
    this.#token = server.token;
  }

  /**
   * Says which repository the open workspace is. A bundle is issued for one
   * repository and one person, so each repository has its own cached copy.
   */
  use(repository: string): void {
    if (repository === this.#repository) return;
    this.#repository = repository;
    this.#tag = undefined;
  }

  #cacheFor(repository: string): string {
    return repository === ""
      ? this.#file
      : this.#file.replace(/\.json$/, `.${repository.replace(/[^a-z0-9._-]/g, "_")}.json`);
  }

  get #cache(): string {
    return this.#cacheFor(this.#repository);
  }

  /** Whether a control plane is configured at all. */
  get configured(): boolean {
    return this.#url !== undefined && this.#url !== "";
  }

  /**
   * The bundle kept from the last successful fetch, if any. `repository` asks
   * for another repository's copy outright — a timed task firing for a project
   * no window has open must not depend on which repository a window last
   * synced. An explicit read leaves the tag alone: it is the fetch path's.
   */
  async cached(repository?: string): Promise<SignedBundle | undefined> {
    const file = repository === undefined ? this.#cache : this.#cacheFor(repository);
    const own = repository === undefined || repository === this.#repository;
    try {
      const cached = JSON.parse(await readFile(file, "utf8")) as Partial<Cached>;
      if (typeof cached.bundle !== "string" || typeof cached.signature !== "string")
        return undefined;
      if (own) this.#tag = cached.tag;
      return { bundle: cached.bundle, signature: cached.signature };
    } catch {
      return undefined;
    }
  }

  /** Points at another control plane, or at none. */
  retarget(url: string | undefined): void {
    this.#url = url?.replace(/\/+$/, "");
    this.#tag = undefined;
  }

  /** Forgets the tag, so the next fetch downloads the bundle even if the server thinks we have it. */
  forget(): void {
    this.#tag = undefined;
  }

  /**
   * Asks the server for the current bundle. Returns `undefined` when the one
   * already held is current; throws when the server cannot be reached or refuses.
   */
  async fetch(): Promise<Cached | undefined> {
    if (!this.configured) return undefined;
    const token = this.#token();
    if (token === undefined) {
      throw new SignedOut();
    }
    const query = this.#repository === "" ? "" : `?repo=${encodeURIComponent(this.#repository)}`;
    const response = await fetch(`${this.#url}/v1/policy/bundle${query}`, {
      headers: {
        authorization: `Bearer ${token}`,
        ...(this.#tag === undefined ? {} : { "if-none-match": this.#tag }),
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 304) return undefined;
    if (response.status === 401) {
      throw new SignedOut();
    }
    if (!response.ok) {
      throw new Error(t("main.control.status", { status: response.status }));
    }
    const body = (await response.json()) as Partial<SignedBundle>;
    if (typeof body.bundle !== "string" || typeof body.signature !== "string") {
      throw new Error(t("main.policy.badBundle"));
    }
    return {
      bundle: body.bundle,
      signature: body.signature,
      tag: response.headers.get("etag") ?? "",
    };
  }

  /** Keeps a bundle the core has accepted. Written to a temporary file first so a crash cannot leave half of one. */
  async remember(bundle: Cached): Promise<void> {
    await mkdir(dirname(this.#cache), { recursive: true });
    const temporary = `${this.#cache}.tmp`;
    await writeFile(temporary, JSON.stringify(bundle));
    await rename(temporary, this.#cache);
    this.#tag = bundle.tag;
  }
}
