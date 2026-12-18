import { timingSafeEqual } from "node:crypto";
import { Controller, Get, Header, Inject, Req } from "@nestjs/common";
import { CONFIG, type Config } from "../config.js";
import { Database } from "../database.js";
import { ApiError } from "../errors.js";
import { MetricsService } from "../metrics.service.js";

/** The pieces of a scrape request the metrics gate reads. */
interface Scrape {
  ip?: string;
  headers: Record<string, string | undefined>;
}

/** The remote addresses that count as this machine for a tokenless scrape. */
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** Whether the request passed through a proxy: the headers every reverse proxy adds. */
const forwarded = (request: Scrape): boolean =>
  request.headers["x-forwarded-for"] !== undefined || request.headers["x-real-ip"] !== undefined;

const same = (given: string, expected: string): boolean => {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

@Controller()
export class HealthController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(MetricsService) private readonly metrics: MetricsService,
    @Inject(CONFIG) private readonly config: Config,
  ) {}

  @Get("healthz")
  async health(): Promise<{ status: "ok" }> {
    await this.db.ping();
    return { status: "ok" };
  }

  /**
   * Prometheus scrapes this; it carries counts and costs only, never content.
   * A configured scrape token is required as a bearer; without one only a
   * caller on this machine is answered (ADR 0101's fallback, so a deployment
   * that forgets the reverse-proxy rule exposes nothing).
   */
  @Get("metrics")
  @Header("content-type", "text/plain; version=0.0.4")
  report(@Req() request: Scrape): Promise<string> {
    const token = this.config.metricsToken;
    if (token !== undefined) {
      const bearer = (request.headers.authorization ?? "").replace(/^Bearer /, "");
      if (!same(bearer, token)) {
        throw new ApiError(401, "unauthorized", "GET /metrics needs its scrape token.");
      }
    } else if (!LOOPBACK.has(request.ip ?? "") || forwarded(request)) {
      // A loopback peer that arrives with forwarding headers is a reverse
      // proxy on this machine relaying whoever asked it — not a scrape run on
      // this machine. The headers can only ever cost the sender the answer,
      // never buy them one, so their presence alone decides.
      throw new ApiError(
        403,
        "forbidden",
        "GET /metrics answers only on this machine; set KAELVIK_METRICS_TOKEN to scrape from elsewhere.",
      );
    }
    return this.metrics.report();
  }
}
