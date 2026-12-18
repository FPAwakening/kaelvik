import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { gitBranch } from "@kaelvik/agent-runtime";
import { app, dialog } from "electron";
import type { Attachment } from "../shared.js";
import { IMAGE_TYPES, MAX_FILE_CHARS, MAX_IMAGE_BYTES } from "./attachments.js";
import { ctx, handle, sendTo, windowWith } from "./context.js";
import type { Host } from "./host.js";
import { t } from "./i18n.js";
import {
  describeRecent,
  mayReopen,
  readMemory,
  updateMemory,
  withoutRecent,
  withRecent,
} from "./recent.js";

/** Opening, switching and listing the projects the sidebar shows. */
export function registerWorkspaceIpc(host: Host): void {
  handle("workspace:choose", async () => {
    const shown = ctx().window;
    if (shown === undefined) return host.info();
    const picked = await dialog.showOpenDialog(shown, { properties: ["openDirectory"] });
    const [path] = picked.filePaths;
    if (!picked.canceled && path !== undefined) {
      await host.openWorkspace(path);
    }
    return host.info();
  });
  handle("workspace:recent", () =>
    describeRecent(readMemory(join(app.getPath("userData"), "workspace.json"))),
  );
  // Like workspace:choose but only registers the directory — it joins the sidebar
  // list without taking over the window; the person opens it by clicking the row.
  handle("workspace:add", async () => {
    const shown = ctx().window;
    if (shown === undefined) {
      return [];
    }
    const picked = await dialog.showOpenDialog(shown, { properties: ["openDirectory"] });
    const [path] = picked.filePaths;
    const file = host.memoryFile();
    if (!picked.canceled && path !== undefined && path !== ctx().workspace) {
      await updateMemory(file, (memory) => ({
        ...memory,
        recent: withRecent(memory.recent, path),
      })).catch(() => undefined);
    }
    return describeRecent(readMemory(file));
  });
  // Only a project opened before through the folder picker can be reopened without it.
  handle("workspace:open", async (path: unknown, options: unknown) => {
    const memory = readMemory(join(app.getPath("userData"), "workspace.json"));
    if (!mayReopen(memory, path)) {
      throw new Error(
        typeof path === "string" ? t("main.projects.gone", { path }) : t("main.projects.none"),
      );
    }
    const given = (options ?? {}) as { stop?: unknown; session?: unknown; fresh?: unknown };
    // A project another window has open is shown there rather than opened twice.
    const elsewhere = windowWith(path);
    if (elsewhere !== undefined && elsewhere !== ctx()) {
      host.focus(elsewhere);
      if (typeof given.session === "string" || given.fresh === true) {
        sendTo(elsewhere, {
          type: "reveal",
          project: path,
          ...(typeof given.session === "string" ? { session: given.session } : {}),
          ...(given.fresh === true ? { fresh: true } : {}),
        });
      }
      return host.info();
    }
    // Whether it is already open is decided in turn: a switch still queued may change it first.
    await host.openWorkspace(path, {
      ...(given.stop === true ? { stop: true } : {}),
      ...(typeof given.session === "string" ? { session: given.session } : {}),
      ...(given.fresh === true ? { fresh: true } : {}),
    });
    return host.info();
  });
  /** This window's conversations that would still be working if it moved to another project. */
  handle("workspace:busy", async () => {
    const mine = host.atStake(ctx());
    const working = await Promise.all(
      mine.map(async (c) => ((await host.busy(c)) ? c : undefined)),
    );
    return working.flatMap((c) =>
      c === undefined
        ? []
        : [
            {
              id: c.id,
              title: c.title || t("main.session.new"),
              state: c.waiting > 0 ? "waiting" : c.running !== undefined ? "running" : "jobs",
            },
          ],
    );
  });

  /**
   * Every remembered project with what the sidebar shows under it: its latest conversations
   * (as last listed when it was open) and the ones at work right now, wherever they are.
   */
  handle("projects:overview", async () => {
    const memory = readMemory(host.memoryFile());
    const marked = await host.marks.all();
    return describeRecent(memory).map((project) => {
      const known = memory.sessions?.[project.path] ?? [];
      const working = [...host.live.values()].filter((c) => c.project === project.path);
      const listed = [
        ...working
          .filter((c) => !known.some((item) => item.id === c.id))
          .map((c) => ({
            id: c.id,
            title: c.title || t("main.session.new"),
            updatedAt: Date.now(),
          })),
        ...known,
      ]
        .filter((item) => marked[item.id]?.archived !== true)
        .slice(0, 8);
      const branch = gitBranch(project.path);
      return {
        ...project,
        ...(branch === undefined ? {} : { branch }),
        ...(memory.seen?.[project.path] === undefined ? {} : { seen: memory.seen[project.path] }),
        ...(windowWith(project.path) !== undefined && windowWith(project.path) !== ctx()
          ? { elsewhere: true }
          : {}),
        sessions: listed.map((item) => {
          const c = host.live.get(item.id);
          const state =
            c === undefined
              ? undefined
              : c.waiting > 0
                ? ("waiting" as const)
                : c.running !== undefined
                  ? ("running" as const)
                  : undefined;
          return {
            id: item.id,
            title: marked[item.id]?.title ?? item.title,
            updatedAt: item.updatedAt,
            ...(state === undefined ? {} : { state }),
          };
        }),
      };
    });
  });
  handle("project:rename", async (path: unknown, name: unknown) => {
    if (typeof path !== "string") return;
    const file = host.memoryFile();
    const wanted = typeof name === "string" ? name.trim().slice(0, 60) : "";
    await updateMemory(file, (memory) => {
      const names = { ...(memory.names ?? {}) };
      if (wanted === "") delete names[path];
      else names[path] = wanted;
      return { ...memory, names };
    }).catch(() => undefined);
  });
  handle("workspace:forget", async (path: unknown) => {
    const file = join(app.getPath("userData"), "workspace.json");
    if (typeof path === "string")
      await updateMemory(file, (memory) => withoutRecent(memory, path)).catch(() => undefined);
    return describeRecent(readMemory(file));
  });
  // Linked directories (ADR 0091): extra roots the file tools may also reach
  // by absolute path. The list is the person's word and lives in the app's
  // data directory; new conversation cores get it as they start.
  handle("linked:list", () => {
    const project = ctx().workspace;
    return project === undefined ? [] : host.linked.of(project);
  });
  handle("linked:add", async (path: unknown) => {
    const shown = ctx().window;
    const project = ctx().workspace;
    if (project === undefined) return [];
    // A suggested directory links without the picker; anything else does not.
    if (typeof path === "string" && path !== "") {
      if (!existsSync(path) || !statSync(path).isDirectory()) return host.linked.of(project);
      return host.linked.add(project, path);
    }
    if (shown === undefined) return [];
    const picked = await dialog.showOpenDialog(shown, { properties: ["openDirectory"] });
    const [pickedPath] = picked.filePaths;
    if (picked.canceled || pickedPath === undefined) return host.linked.of(project);
    return host.linked.add(project, pickedPath);
  });
  // Directories worth offering in the session's linked-dirs menu: the
  // remembered projects and whatever is linked elsewhere, minus what the
  // project already reaches.
  handle("linked:suggest", () => {
    const project = ctx().workspace;
    if (project === undefined) return [];
    const file = join(app.getPath("userData"), "workspace.json");
    const resolved = new Set([project, ...host.linked.of(project)].map((dir) => resolve(dir)));
    const candidates = [
      ...describeRecent(readMemory(file)).map((item) => item.path),
      ...host.linked.all(),
    ];
    const seen = new Set<string>();
    return candidates.filter((dir) => {
      const key = resolve(dir);
      if (resolved.has(key) || seen.has(key)) return false;
      seen.add(key);
      return existsSync(dir);
    });
  });
  handle("linked:remove", (path: unknown) => {
    const project = ctx().workspace;
    if (project === undefined || typeof path !== "string") return [];
    return host.linked.remove(project, path);
  });
  handle("attachments:pick", async () => {
    const empty = { attachments: [] as Attachment[], problems: [] as string[] };
    const shown = ctx().window;
    if (shown === undefined) return empty;
    const picked = await dialog.showOpenDialog(shown, {
      properties: ["openFile", "multiSelections"],
    });
    if (picked.canceled) return empty;
    const attachments: Attachment[] = [];
    const problems: string[] = [];
    for (const path of picked.filePaths.slice(0, 12)) {
      const name = basename(path);
      const mediaType = IMAGE_TYPES[name.split(".").at(-1)?.toLowerCase() ?? ""];
      try {
        const bytes = await readFile(path);
        if (mediaType !== undefined) {
          if (bytes.length > MAX_IMAGE_BYTES) problems.push(t("main.attach.tooBig", { name }));
          else attachments.push({ kind: "image", name, mediaType, data: bytes.toString("base64") });
        } else if (bytes.subarray(0, 8192).includes(0)) {
          problems.push(t("main.attach.notText", { name }));
        } else {
          const text = bytes.toString("utf8");
          if (text.length > MAX_FILE_CHARS)
            problems.push(t("main.attach.tooLong", { name, n: MAX_FILE_CHARS }));
          attachments.push({ kind: "file", name, text: text.slice(0, MAX_FILE_CHARS) });
        }
      } catch {
        problems.push(t("main.attach.readFail", { name }));
      }
    }
    return { attachments, problems };
  });
  handle("workspace:spawn", async (path: unknown, options: unknown) => {
    // Another window in this same process: every window shares the one store and its write queue.
    if (typeof path !== "string" || path.trim() === "" || path === ctx().workspace) return false;
    if (!existsSync(path) || !statSync(path).isDirectory()) return false;
    await host.openWindow(path, (options as { fresh?: unknown } | undefined)?.fresh === true);
    return true;
  });
}
