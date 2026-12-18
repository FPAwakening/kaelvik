import { shell } from "electron";
import { ctx, emit, handle } from "./context.js";
import type { Host } from "./host.js";
import { t } from "./i18n.js";

/** The control plane: probing and connecting to an organization, and signing in to it. */
export function registerOrgIpc(host: Host): void {
  const { account } = host;
  handle("org:probe", async (raw: unknown) => {
    const url = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
    if (!/^https?:\/\/[^\s/]+/.test(url)) return { error: t("main.org.urlScheme") };
    try {
      const response = await fetch(`${url}/v1/policy/key`, {
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) return { error: t("main.org.status", { status: response.status }) };
      const { publicKey } = (await response.json()) as { publicKey?: unknown };
      if (typeof publicKey !== "string" || !/^[0-9a-f]{64}$/i.test(publicKey)) {
        return { error: t("main.org.noPubkey") };
      }
      const key = publicKey.toLowerCase();
      // The fingerprint is computed here from the key itself, not taken from what the server says.
      return {
        url,
        publicKey: key,
        fingerprint: host.keyFingerprint(key),
        ...(host.presetPolicyKey !== "" && host.presetPolicyKey !== key
          ? { mismatch: t("main.org.mismatch") }
          : {}),
        ...(url.startsWith("http://") ? { insecure: true } : {}),
      };
    } catch (error) {
      return { error: t("main.org.unreachable", { detail: (error as Error).message }) };
    }
  });
  /** Switches the control plane now: saves it, points the sign-in and the policy at it, and restarts the cores. */
  handle("org:connect", async (raw: unknown) => {
    const given = (raw ?? {}) as { url?: unknown; policyKey?: unknown };
    const url = typeof given.url === "string" ? given.url : "";
    const policyKey = typeof given.policyKey === "string" ? given.policyKey.toLowerCase() : "";
    if (host.presetPolicyKey !== "" && policyKey !== "" && policyKey !== host.presetPolicyKey) {
      return t("main.org.keyMismatch");
    }
    if ([...host.live.values()].some((c) => c.running !== undefined)) {
      return t("main.org.busySwitch");
    }
    const problem = host.writeServer({ url, policyKey });
    if (problem !== undefined) return problem;
    const saved = host.readServer();
    if (saved.url === "") delete process.env.KAELVIK_SERVER_URL;
    else process.env.KAELVIK_SERVER_URL = saved.url;
    if (saved.policyKey === "") {
      if (host.presetPolicyKey === "") delete process.env.KAELVIK_POLICY_KEY;
    } else process.env.KAELVIK_POLICY_KEY = saved.policyKey;
    host.serverAtStart.url = process.env.KAELVIK_SERVER_URL ?? "";
    host.serverAtStart.policyKey = process.env.KAELVIK_POLICY_KEY ?? "";
    await account.retarget(process.env.KAELVIK_SERVER_URL);
    host.policySync.retarget(process.env.KAELVIK_SERVER_URL);
    // New cores start with the new key; the conversation on screen starts afresh in the same project.
    const open = ctx().workspace;
    if (open !== undefined) {
      // Same project, new cores: the switch only happens for a different path, so leave first.
      await host.serially(async () => {
        ctx().workspace = undefined;
      });
      await host.openWorkspace(open);
    }
    emit({ type: "auth", state: account.state });
    emit({ type: "sessions" });
    return undefined;
  });
  handle("auth:get", () => account.state);
  handle("auth:begin", () =>
    account.begin(() => {
      void host.refreshGateway();
      void host.refreshGit();
      void host.syncPolicy("server");
      host.uploadAudit();
    }),
  );
  handle("auth:cancel", () => account.cancel());
  handle("auth:signout", async () => {
    await account.signOut();
    await host.refreshGateway();
    await host.refreshGit();
  });
  handle("auth:open", () => {
    const url = account.state.signIn?.verificationUri ?? "";
    // Only ever a web page, and only over TLS unless it is this machine.
    if (/^https:\/\//.test(url) || /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) {
      void shell.openExternal(url);
    }
  });
}
