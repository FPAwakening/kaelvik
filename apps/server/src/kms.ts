/** Client for the organization's key management service (FR-DS-03). */
export interface KmsConfig {
  /** Base address, for example https://kms.internal/v1. */
  url: string;
  /** The wrapping key's name or id at the service. */
  keyId: string;
  /** Bearer credential when the service asks for one. */
  token?: string | undefined;
}

/**
 * A deliberately small, vendor-neutral envelope protocol: `POST {url}/wrap`
 * and `POST {url}/unwrap` exchange `{ key, plaintext|wrapped }` JSON. Any
 * service that fronts a real KMS (Vault Transit, a cloud KMS proxy, a home
 * service on a hardware key) can answer it. The point of the round-trip is
 * that unwrap is a permission the organization can withdraw: once the KMS
 * refuses, nothing on this host can open the wrapped key, which is what
 * remote revocation means for the data keys.
 */
export class Kms {
  readonly #url: string;
  readonly #keyId: string;
  readonly #token: string | undefined;
  readonly #fetch: typeof fetch;

  constructor(config: KmsConfig, fetcher: typeof fetch = fetch) {
    this.#url = config.url.replace(/\/+$/, "");
    this.#keyId = config.keyId;
    this.#token = config.token;
    this.#fetch = fetcher;
  }

  /** The name reported in logs and records, never the credential. */
  get keyId(): string {
    return this.#keyId;
  }

  async #call(
    kind: "wrap" | "unwrap",
    body: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    const response = await this.#fetch(`${this.#url}/${kind}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.#token === undefined ? {} : { authorization: `Bearer ${this.#token}` }),
      },
      body: JSON.stringify({ key: this.#keyId, ...body }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(`KMS ${kind} refused with ${response.status}`);
    }
    return (await response.json()) as Record<string, unknown>;
  }

  /** Seals a data key at the service; the answer is an opaque blob only it can open. */
  async wrap(plaintext: Buffer): Promise<string> {
    const answer = await this.#call("wrap", { plaintext: plaintext.toString("base64") });
    const wrapped = answer.wrapped;
    if (typeof wrapped !== "string" || wrapped === "") {
      throw new Error("KMS wrap answered without a wrapped blob");
    }
    return wrapped;
  }

  /** Opens a blob the service sealed; a refusal means the key was revoked. */
  async unwrap(wrapped: string): Promise<Buffer> {
    const answer = await this.#call("unwrap", { wrapped });
    const plaintext = answer.plaintext;
    if (typeof plaintext !== "string") {
      throw new Error("KMS unwrap answered without a plaintext");
    }
    const key = Buffer.from(plaintext, "base64");
    if (key.length === 0) throw new Error("KMS unwrap answered an empty key");
    return key;
  }
}
