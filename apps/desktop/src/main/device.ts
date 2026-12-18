import { mkdir, readFile, writeFile } from "node:fs/promises";
import { hostname, platform } from "node:os";
import { join } from "node:path";
import {
  createDeviceIdentity,
  readDeviceIdentity,
  signDeviceChallenge,
} from "@kaelvik/agent-runtime";

export interface DeviceReport {
  key: string;
  name: string;
  publicKey?: string;
  secretKey?: string;
}

/**
 * The identity this machine gives the control plane when it signs in. Since
 * ADR 0024 it is an Ed25519 keypair whose fingerprint is the key: a file from
 * before then — a bare random UUID anyone could copy — is upgraded in place,
 * because nothing it named was ever bound to this machine. Made once and kept
 * so an administrator can tell this device apart — and revoke it — across
 * every session it opens.
 */
export async function deviceInfo(dir: string): Promise<DeviceReport> {
  const name = `${hostname()} (${platform()})`;
  const file = join(dir, "device.json");
  try {
    const saved = JSON.parse(await readFile(file, "utf8")) as unknown;
    const identity = readDeviceIdentity(saved);
    if (identity !== undefined) return { ...identity, name };
  } catch {
    // Missing or unreadable: a fresh identity is made below.
  }
  const identity = createDeviceIdentity();
  await mkdir(dir, { recursive: true });
  await writeFile(
    file,
    JSON.stringify({
      key: identity.key,
      publicKey: identity.publicKey,
      secretKey: identity.secretKey,
    }),
    { mode: 0o600 },
  );
  return { ...identity, name };
}

/** What the sign-in poll sends: the device, plus its proof over this sign-in's handle. */
export function deviceProof(device: DeviceReport, handle: string): Record<string, string> {
  const report: Record<string, string> = { key: device.key, name: device.name };
  if (device.publicKey !== undefined && device.secretKey !== undefined) {
    report.publicKey = device.publicKey;
    report.proof = signDeviceChallenge(
      { key: device.key, publicKey: device.publicKey, secretKey: device.secretKey },
      handle,
    );
  }
  return report;
}
