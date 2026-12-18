import type { Signer } from "./signing.js";

export const CONNECTOR_TOKEN_TTL_SECONDS = 900;

export interface ConnectorTokenClaims {
  iss: string;
  sub: string;
  login: string;
  name: string;
  aud: string;
  scope: "mcp-user";
  iat: number;
  exp: number;
}

/**
 * A JWS (compact serialization, `alg: EdDSA`) the desktop presents to an
 * organization's connector as `Authorization: Bearer` so the connector can
 * tell which member is calling (ADR 0082). Signed with the same key that
 * signs policy; connectors verify it against the public key `GET
 * /v1/policy/key` publishes.
 */
export function connectorToken(signer: Signer, claims: ConnectorTokenClaims): string {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const input = `${header}.${payload}`;
  const signature = Buffer.from(signer.sign(input), "hex").toString("base64url");
  return `${input}.${signature}`;
}

/**
 * The address a connector token may be minted for: an `https` URL, or `http`
 * only to this machine — the same rule clients hold remote MCP servers to, so
 * a bearer never crosses a network unencrypted.
 */
export function remoteConnectorUrl(command: string): string | undefined {
  let url: URL;
  try {
    url = new URL(command);
  } catch {
    return undefined;
  }
  if (url.protocol === "https:") return url.toString();
  if (url.protocol !== "http:") return undefined;
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ? url.toString() : undefined;
}
