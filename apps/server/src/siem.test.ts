import { createSocket } from "node:dgram";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { SiemService } from "./siem.service.js";

function fakeAudit(): { listener?: (org: string, record: never) => void } {
  const box: { listener?: (org: string, record: never) => void } = {};
  return box;
}

const RECORD = {
  n: 1,
  device: "desk",
  log: "audit",
  seq: 1,
  ts: 1_700_000_000_000,
  tool: "shell_run",
  target: "rm -rf /",
  decision: "denied",
  detail: "",
  project: "app",
  actor: "dawn",
  uploadedBy: "dawn",
  receivedAt: 1_700_000_000_001,
} as never;

const services: SiemService[] = [];
afterEach(async () => {
  while (services.length > 0) await services.pop()?.stop();
});

describe("SiemService", () => {
  it("does nothing when nothing is configured", () => {
    const siem = new SiemService({ syslog: [], webhooks: [] });
    services.push(siem);
    expect(siem.active).toBe(false);
    // Attaching to nothing must be a no-op rather than a crash.
    siem.attach({ addListener: () => () => {} } as never);
  });

  it("posts JSON batches to the configured webhooks", async () => {
    const bodies: { authorization: string | undefined; events: { decision: string }[] }[] = [];
    const fetcher = (async (_url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      bodies.push({
        authorization: (init?.headers as Record<string, string> | undefined)?.authorization,
        events: body.events,
      });
      return { ok: true } as Response;
    }) as typeof fetch;
    const siem = new SiemService(
      { syslog: [], webhooks: [{ url: "https://siem.example.test/in", token: "tk" }] },
      fetcher,
    );
    services.push(siem);
    const audit = fakeAudit();
    siem.attach({
      addListener: (listener: (org: string, record: never) => void) => {
        audit.listener = listener;
        return () => {};
      },
    } as never);
    audit.listener?.("org-a", RECORD);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.authorization).toBe("Bearer tk");
    expect(bodies[0]?.events[0]?.decision).toBe("denied");
  });

  it("retries a failed delivery and eventually delivers", async () => {
    let calls = 0;
    const fetcher = (async () => {
      calls += 1;
      return { ok: calls > 1 } as Response;
    }) as typeof fetch;
    const siem = new SiemService({ syslog: [], webhooks: [{ url: "https://x.test/in" }] }, fetcher);
    services.push(siem);
    const audit = fakeAudit();
    siem.attach({
      addListener: (listener: (org: string, record: never) => void) => {
        audit.listener = listener;
        return () => {};
      },
    } as never);
    audit.listener?.("org-a", RECORD);
    // First attempt fails immediately; the retry lands after the backoff.
    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it("sends RFC 5424 lines over udp with the severity mapped from the decision", async () => {
    const lines: string[] = [];
    const receiver = createSocket("udp4");
    const received = new Promise<void>((resolve) => {
      receiver.on("message", (msg) => {
        lines.push(msg.toString());
        resolve();
      });
    });
    receiver.bind(0);
    await new Promise((resolve) => receiver.once("listening", resolve));
    const port = (receiver.address() as AddressInfo).port;
    try {
      const siem = new SiemService({ syslog: [`udp://127.0.0.1:${port}`], webhooks: [] });
      services.push(siem);
      const audit = fakeAudit();
      siem.attach({
        addListener: (listener: (org: string, record: never) => void) => {
          audit.listener = listener;
          return () => {};
        },
      } as never);
      audit.listener?.("org-a", RECORD);
      await received;
      expect(lines[0]).toMatch(/^<132>1 /); // local0(16)*8 + warning(4)
      expect(lines[0]).toContain("kaelvik-server");
      expect(lines[0]).toContain('"decision":"denied"');
    } finally {
      receiver.close();
    }
  });
});
