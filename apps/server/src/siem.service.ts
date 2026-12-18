import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { Socket as TcpSocket } from "node:net";
import { hostname } from "node:os";
import type { AuditRecord } from "@kaelvik/protocol";
import type { AuditService } from "./audit.service.js";

/** One event as the forwarder carries it. */
interface Item {
  org: string;
  record: AuditRecord;
}

/**
 * One outbound destination. `send` is handed a batch and must throw when the
 * batch could not be delivered; the service retries the same batch with
 * backoff and never drops it for a transport error.
 */
interface Sink {
  readonly name: string;
  send(items: readonly Item[]): Promise<void>;
  close(): void;
}

/** How many undelivered events a sink may hold before the oldest are dropped. */
const QUEUE_MAX = 10_000;
/** A batch per send keeps one slow destination from dragging the rest. */
const BATCH = 100;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 60_000;

/** The decision → syslog severity mapping: refusals and violations stand out. */
function severity(record: AuditRecord): number {
  switch (record.decision) {
    case "violation":
    case "failed":
      return 3; // error
    case "denied":
    case "refused":
    case "blocked":
      return 4; // warning
    default:
      return 6; // informational
  }
}

/** RFC 5424: <PRI>1 TIMESTAMP HOST APP PID MSGID SD MSG — the event JSON as MSG. */
function syslogLine(org: string, record: AuditRecord, app: string): string {
  const pri = 16 * 8 + severity(record); // local0
  const ts = new Date(record.ts).toISOString();
  const host = hostname() || "-";
  const msg = JSON.stringify({ org, ...record });
  return `<${pri}>1 ${ts} ${host} ${app} - - - ${msg}`;
}

/** One syslog address: udp://host:514 or tcp://host:514. */
function syslogSink(url: string, app: string): Sink {
  const parsed = new URL(url);
  const port = Number(parsed.port || 514);
  const host = parsed.hostname;
  if (host === "") throw new Error(`syslog address ${url} names no host`);
  if (parsed.protocol !== "udp:" && parsed.protocol !== "tcp:") {
    throw new Error(`syslog address ${url} must be udp:// or tcp://`);
  }
  if (parsed.protocol === "udp:") {
    const socket: UdpSocket = createSocket("udp4");
    socket.unref();
    return {
      name: url,
      send: (items) =>
        Promise.all(
          items.map(
            ({ org, record }) =>
              new Promise<void>((resolve, reject) => {
                socket.send(syslogLine(org, record, app), port, host, (error) =>
                  error === null ? resolve() : reject(error),
                );
              }),
          ),
        ).then(() => undefined),
      close: () => socket.close(),
    };
  }

  // TCP: RFC 6587 octet counting — "<len> <msg>".
  const socket = new TcpSocket();
  socket.unref();
  let connected = false;
  const backlog: string[] = [];
  socket.on("connect", () => {
    connected = true;
    for (const line of backlog.splice(0)) socket.write(`${Buffer.byteLength(line)} ${line}`);
  });
  socket.on("close", () => {
    connected = false;
    setTimeout(() => socket.connect(port, host), RETRY_MIN_MS).unref();
  });
  socket.on("error", () => {
    socket.destroy();
  });
  socket.connect(port, host);
  return {
    name: url,
    send: async (items) => {
      const lines = items.map(({ org, record }) => syslogLine(org, record, app));
      if (connected) {
        for (const line of lines) socket.write(`${Buffer.byteLength(line)} ${line}`);
        return;
      }
      // Holding them in memory beats pretending they were delivered: on
      // reconnect they go out, and the queue bound still applies upstream.
      backlog.push(...lines);
      while (backlog.length > QUEUE_MAX) backlog.shift();
    },
    close: () => socket.destroy(),
  };
}

function webhookSink(url: string, token: string | undefined, fetcher: typeof fetch = fetch): Sink {
  return {
    name: url,
    send: async (items) => {
      const response = await fetcher(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify({
          source: "kaelvik-server",
          events: items.map(({ org, record }) => ({ org, ...record })),
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`webhook answered ${response.status}`);
    },
    close: () => {},
  };
}

/**
 * Forwards every committed audit record to the security platform the
 * deployment names (FR-AU-05): syslog lines over UDP or octet-counted TCP,
 * and/or JSON batches to webhooks. Forwarding is deliberately best-effort
 * — the audit chain is the record of truth; a dead destination slows
 * nothing and loses only what the bounded queue overflows, each drop logged.
 */
export class SiemService {
  readonly #sinks: Sink[] = [];
  readonly #queues = new Map<Sink, Item[]>();
  readonly #pending = new Map<Sink, Promise<void>>();
  readonly #misses = new Map<Sink, number>();

  constructor(
    config: {
      syslog: string[];
      webhooks: { url: string; token?: string | undefined }[];
    },
    fetcher?: typeof fetch,
  ) {
    for (const url of config.syslog) {
      try {
        this.#sinks.push(syslogSink(url, "kaelvik-server"));
      } catch (error) {
        console.error(`SIEM: cannot parse ${url}:`, error);
      }
    }
    for (const { url, token } of config.webhooks) {
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
          throw new Error("a webhook address must be http(s)");
        }
        this.#sinks.push(webhookSink(url, token, fetcher));
      } catch (error) {
        console.error(`SIEM: cannot parse ${url}:`, error);
      }
    }
    for (const sink of this.#sinks) this.#queues.set(sink, []);
  }

  /** Whether anything is configured to receive. */
  get active(): boolean {
    return this.#sinks.length > 0;
  }

  /** Hangs the forwarder on the audit chain's committed-records hook. */
  attach(audit: AuditService): void {
    if (!this.active) return;
    audit.addListener((org, record) => {
      for (const sink of this.#sinks) {
        const queue = this.#queues.get(sink);
        if (queue === undefined) continue;
        if (queue.length >= QUEUE_MAX) {
          queue.shift();
          console.error(`SIEM: ${sink.name} is ${queue.length} behind; dropping the oldest event.`);
        }
        queue.push({ org, record });
      }
      for (const sink of this.#sinks) this.#drain(sink);
    });
  }

  #drain(sink: Sink): void {
    if (this.#pending.has(sink)) return;
    const queue = this.#queues.get(sink);
    if (queue === undefined || queue.length === 0) return;
    const batch = queue.splice(0, Math.min(BATCH, queue.length));
    const sending = (async () => {
      try {
        await sink.send(batch);
        this.#misses.delete(sink);
      } catch (error) {
        queue.unshift(...batch);
        const misses = (this.#misses.get(sink) ?? 0) + 1;
        this.#misses.set(sink, misses);
        console.error(`SIEM: ${sink.name} delivery failed:`, error);
        await new Promise<void>((resolve) => {
          setTimeout(resolve, Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** (misses - 1))).unref();
        });
      } finally {
        this.#pending.delete(sink);
      }
      this.#drain(sink);
    })();
    this.#pending.set(sink, sending);
  }

  /** For tests and shutdown: waits for in-flight sends and closes the sinks. */
  async stop(): Promise<void> {
    await Promise.allSettled([...this.#pending.values()]);
    for (const sink of this.#sinks) sink.close();
  }
}
