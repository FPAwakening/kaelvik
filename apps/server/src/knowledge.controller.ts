import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { eq } from "drizzle-orm";
import { AuditService } from "./audit.service.js";
import { Database } from "./database.js";
import { ApiError } from "./errors.js";
import { CapabilityGuard, RequireCapability, type WithCaller } from "./guards.js";
import { KnowledgeError, KnowledgeService } from "./knowledge.service.js";
import { projectOf } from "./llm.controller.js";
import { ProjectsService } from "./projects.service.js";
import { users } from "./schema.js";

/**
 * The knowledge base's endpoints (FR-KB-02). Administrators and automation
 * file documents, specs and merged-request digests; members' agents search
 * them, and the search only ever sees what their project and department
 * allow (FR-KB-03).
 */
@Controller("v1")
export class KnowledgeController {
  constructor(
    @Inject(KnowledgeService) private readonly knowledge: KnowledgeService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(Database) private readonly db: Database,
    @Inject(ProjectsService) private readonly projects: ProjectsService,
  ) {}

  #org(request: WithCaller): { org: string; who: string } {
    const caller = request.caller;
    if (caller === undefined) throw new ApiError(401, "unauthorized", "Sign in first.");
    return { org: caller.org, who: caller.label };
  }

  /**
   * What the member asking may retrieve. Their department is read from the
   * membership row, never from a header: a header the desktop writes would
   * let anyone widen their own view (FR-KB-03). The project is named by a
   * header, so it counts only where the directory agrees: a registered
   * project the member is not in scopes nothing for them. A repository nobody
   * registered has no membership to check, and its name is a filter only.
   */
  @Get("knowledge/search")
  @UseGuards(CapabilityGuard)
  @RequireCapability("agent.use")
  async search(
    @Req() request: WithCaller,
    @Query() query: Record<string, string | undefined>,
  ): Promise<{ results: unknown[] }> {
    const caller = request.caller;
    if (caller === undefined) throw new ApiError(401, "unauthorized", "Sign in first.");
    const q = (query.q ?? "").trim();
    if (q === "") return { results: [] };
    const department =
      caller.user === undefined
        ? ""
        : await this.db.within(caller.org, async (db) => {
            const [row] = await db
              .select({ department: users.department })
              .from(users)
              .where(eq(users.id, caller.user?.id ?? ""))
              .limit(1);
            return row?.department ?? "";
          });
    const named = projectOf(request);
    const standing =
      named === undefined || caller.user === undefined
        ? undefined
        : await this.projects.roleIn(caller.org, named, caller.user);
    const results = await this.knowledge.search(caller.org, q, {
      project: standing?.role === "none" ? undefined : named,
      department,
    });
    return {
      results: results.map(({ score, ...doc }) => doc),
    };
  }

  @Get("admin/knowledge")
  @UseGuards(CapabilityGuard)
  @RequireCapability("console.read")
  list(@Req() request: WithCaller): Promise<unknown> {
    const { org } = this.#org(request);
    return this.knowledge.list(org);
  }

  @Post("admin/knowledge")
  @HttpCode(201)
  @UseGuards(CapabilityGuard)
  @RequireCapability("knowledge.manage")
  async add(
    @Req() request: WithCaller,
    @Body() body: { title?: string; body?: string },
  ): Promise<unknown> {
    const { org, who } = this.#org(request);
    if (typeof body?.title !== "string" || typeof body?.body !== "string") {
      throw new ApiError(400, "invalid_request", "title and body are required");
    }
    try {
      const doc = await this.knowledge.add(
        org,
        { ...body, title: body.title, body: body.body },
        who,
      );
      await this.audit
        .record(org, who, {
          tool: "knowledge",
          target: doc.id,
          decision: "added",
          detail: `${doc.kind}: ${doc.title}`,
        })
        .catch(() => undefined);
      return doc;
    } catch (error) {
      if (error instanceof KnowledgeError) throw new ApiError(400, "invalid", error.message);
      throw error;
    }
  }

  /** Bulk filing for automation — CI pushing merged-request digests, a wiki crawler, and the like. */
  @Post("admin/knowledge/import")
  @HttpCode(201)
  @UseGuards(CapabilityGuard)
  @RequireCapability("knowledge.manage")
  async import(
    @Req() request: WithCaller,
    @Body() body: { items?: unknown },
  ): Promise<{ added: number }> {
    const { org, who } = this.#org(request);
    const items = Array.isArray(body?.items) ? body.items : [];
    if (items.length === 0 || items.length > 200) {
      throw new ApiError(400, "invalid_request", "items must be 1 to 200 entries");
    }
    let added = 0;
    for (const item of items) {
      const entry = item as { title?: unknown; body?: unknown };
      if (typeof entry?.title !== "string" || typeof entry?.body !== "string") {
        throw new ApiError(400, "invalid_request", "every item needs a title and a body");
      }
    }
    for (const item of items) {
      try {
        await this.knowledge.add(org, item as { title: string; body: string }, who);
        added += 1;
      } catch (error) {
        if (error instanceof KnowledgeError) {
          throw new ApiError(400, "invalid", `item ${added + 1}: ${error.message}`);
        }
        throw error;
      }
    }
    await this.audit
      .record(org, who, {
        tool: "knowledge",
        target: "import",
        decision: "added",
        detail: `${added} entries`,
      })
      .catch(() => undefined);
    return { added };
  }

  @Delete("admin/knowledge/:id")
  @HttpCode(204)
  @UseGuards(CapabilityGuard)
  @RequireCapability("knowledge.manage")
  async remove(@Req() request: WithCaller, @Param("id") id: string): Promise<void> {
    const { org, who } = this.#org(request);
    if (!(await this.knowledge.remove(org, id))) {
      throw new ApiError(404, "not_found", "No such entry.");
    }
    await this.audit
      .record(org, who, { tool: "knowledge", target: id, decision: "removed" })
      .catch(() => undefined);
  }
}
