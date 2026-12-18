import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { t } from "./i18n.js";

export interface ServerConfig {
  /** What `server.json` holds now; empty strings where it holds nothing. */
  read(): { url: string; policyKey: string };
  /** Saves the control plane's address and key. Returns a sentence when they are not acceptable. */
  write(input: { url: string; policyKey: string }): string | undefined;
  /** What this run started with, to tell whether a save needs a restart. */
  atStart: { url: string; policyKey: string };
  /** The key an installer or the environment set; a wizard may not replace it with another. */
  presetPolicyKey: string;
}

/**
 * Which control plane this app answers to, as set on the settings page. Kept
 * as a plain file: an address and a public key are not secrets, and they are
 * needed before the credential store can be used. They take the place of the
 * environment variables of the same meaning, and apply from the next start.
 */
export function applyServerConfig(
  userData: string,
  env: NodeJS.ProcessEnv = process.env,
): ServerConfig {
  const serverFile = join(userData, "server.json");
  function read(): { url: string; policyKey: string } {
    try {
      const { url, policyKey } = JSON.parse(readFileSync(serverFile, "utf8")) as Record<
        string,
        unknown
      >;
      return {
        url: typeof url === "string" ? url : "",
        policyKey: typeof policyKey === "string" ? policyKey : "",
      };
    } catch {
      return { url: "", policyKey: "" };
    }
  }
  /** A key set in the environment (by an installer or an administrator) before `server.json` is applied. */
  const launchPolicyKey = (env.KAELVIK_POLICY_KEY ?? "").trim().toLowerCase();
  {
    const saved = read();
    if (saved.url !== "") env.KAELVIK_SERVER_URL = saved.url;
    if (saved.policyKey !== "") env.KAELVIK_POLICY_KEY = saved.policyKey;
  }
  const atStart = {
    url: env.KAELVIK_SERVER_URL ?? "",
    policyKey: env.KAELVIK_POLICY_KEY ?? "",
  };

  function write(input: { url: string; policyKey: string }): string | undefined {
    const url = input.url.trim().replace(/\/+$/, "");
    const policyKey = input.policyKey.trim().toLowerCase();
    if (url !== "" && !/^https?:\/\/[^\s/]+/.test(url)) return t("main.org.urlScheme");
    if (policyKey !== "" && !/^[0-9a-f]{64}$/.test(policyKey)) return t("main.org.keyFormat");
    if ((url === "") !== (policyKey === "")) return t("main.org.pair");
    mkdirSync(dirname(serverFile), { recursive: true });
    writeFileSync(serverFile, JSON.stringify({ url, policyKey }));
    return undefined;
  }

  const presetPolicyKey = /^[0-9a-f]{64}$/.test(launchPolicyKey) ? launchPolicyKey : "";
  return { read, write, atStart, presetPolicyKey };
}

/** A short form of a policy key to compare by eye: the start of its SHA-256, in groups of four. */
export function keyFingerprint(hex: string): string {
  const digest = createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex").slice(0, 32);
  return (digest.toUpperCase().match(/.{4}/g) ?? []).join("-");
}
