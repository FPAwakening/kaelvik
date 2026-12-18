import { ApiError } from "../errors.js";
import type { Caller, WithCaller } from "../guards.js";

export interface Reply {
  header(name: string, value: string): unknown;
  status(code: number): unknown;
}

export function caller(request: WithCaller): Caller {
  if (request.caller === undefined) {
    throw new ApiError(401, "unauthorized", "Sign in first.");
  }
  return request.caller;
}

/** A policy's `mcpServers` list: named servers, each optionally asking to carry the caller's identity (ADR 0082). */
export function serversValid(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length <= 20 &&
    value.every(
      (server) =>
        typeof (server as { name?: unknown }).name === "string" &&
        ((server as { name?: string }).name ?? "").trim() !== "" &&
        typeof (server as { command?: unknown }).command === "string" &&
        ((server as { command?: string }).command ?? "").trim() !== "" &&
        ((server as { command?: string }).command ?? "").length <= 1000 &&
        ((server as { identity?: unknown }).identity === undefined ||
          (server as { identity?: unknown }).identity === "user"),
    )
  );
}
