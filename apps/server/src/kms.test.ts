import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Kms } from "./kms.js";
import { ReplayKek } from "./replay.service.js";

/** A stand-in for the enterprise service: it keeps the wrapped blobs it made. */
function fakeKms(revoked = false) {
  const held = new Map<string, string>();
  const calls: { kind: string; key: string }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const kind = url.endsWith("/wrap") ? "wrap" : "unwrap";
    const body = JSON.parse(String(init?.body)) as {
      key: string;
      plaintext?: string;
      wrapped?: string;
    };
    calls.push({ kind, key: body.key });
    if (revoked) {
      return new Response(JSON.stringify({ error: "key disabled" }), { status: 403 });
    }
    if (kind === "wrap") {
      const wrapped = `kms:${Buffer.from(String(body.plaintext)).toString("base64")}`;
      held.set(wrapped, String(body.plaintext));
      return new Response(JSON.stringify({ wrapped }), { status: 200 });
    }
    const plaintext = held.get(String(body.wrapped));
    return plaintext === undefined
      ? new Response(JSON.stringify({ error: "not ours" }), { status: 403 })
      : new Response(JSON.stringify({ plaintext }), { status: 200 });
  }) as typeof fetch;
  return { fetcher, calls };
}

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop() ?? "", { recursive: true, force: true });
});
const dir = async () => {
  const made = await mkdtemp(join(tmpdir(), "kaelvik-kms-test-"));
  dirs.push(made);
  return made;
};

describe("KMS wrapping (FR-DS-03)", () => {
  it("keeps only the wrapped blob on disk and unwraps through the service at every start", async () => {
    const where = await dir();
    const kms = fakeKms();
    const first = await ReplayKek.open(
      where,
      new Kms({ url: "https://kms.test/v1", keyId: "kek" }, kms.fetcher),
    );
    const dek = randomBytes(32);
    const wrapped = first.wrap(dek);
    // The file must not hold anything that opens data by itself.
    const onDisk = await readFile(join(where, "replay-kek.key"), "utf8");
    expect(JSON.parse(onDisk)).toMatchObject({ v: 1 });
    expect(onDisk).not.toContain(first.wrap(dek).split(".")[1] ?? "never");

    // A restart opens the same key through the service.
    const second = await ReplayKek.open(
      where,
      new Kms({ url: "https://kms.test/v1", keyId: "kek" }, kms.fetcher),
    );
    expect(second.unwrap(wrapped).equals(dek)).toBe(true);
    expect(kms.calls.some((call) => call.kind === "unwrap" && call.key === "kek")).toBe(true);
  });

  it("fails closed when the service refuses — that refusal is the remote revocation", async () => {
    const where = await dir();
    const kms = fakeKms();
    await ReplayKek.open(where, new Kms({ url: "https://kms.test/v1", keyId: "kek" }, kms.fetcher));
    await expect(
      ReplayKek.open(
        where,
        new Kms({ url: "https://kms.test/v1", keyId: "kek" }, fakeKms(true).fetcher),
      ),
    ).rejects.toThrow(/refused|403/);
    // And no KMS configured at all cannot silently regenerate either.
    await expect(ReplayKek.open(where)).rejects.toThrow(/KMS-wrapped/);
  });

  it("migrates a bare legacy key file to its wrapped form", async () => {
    const where = await dir();
    const plain = await ReplayKek.open(where);
    const dek = randomBytes(32);
    const wrapped = plain.wrap(dek);
    // The legacy form is a bare base64 key, not a JSON envelope.
    const before = await readFile(join(where, "replay-kek.key"), "utf8");
    expect(() => JSON.parse(before)).toThrow();

    const kms = fakeKms();
    const migrated = await ReplayKek.open(
      where,
      new Kms({ url: "https://kms.test/v1", keyId: "kek" }, kms.fetcher),
    );
    expect(migrated.unwrap(wrapped).equals(dek)).toBe(true);
    expect(JSON.parse(await readFile(join(where, "replay-kek.key"), "utf8"))).toMatchObject({
      v: 1,
    });
  });
});
