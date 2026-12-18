import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  describeRecent,
  mayReopen,
  pruned,
  RECENT_LIMIT,
  readMemory,
  updateMemory,
  withoutRecent,
  withRecent,
} from "./recent.js";

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "kaelvik-recent-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("recent projects", () => {
  it("puts the latest first, once, and keeps a bounded list", () => {
    let list: string[] = [];
    for (let i = 0; i < RECENT_LIMIT + 3; i++) list = withRecent(list, `/p/${i}`);
    list = withRecent(list, "/p/5");
    expect(list[0]).toBe("/p/5");
    expect(list).toHaveLength(RECENT_LIMIT);
    expect(new Set(list).size).toBe(list.length);
  });

  it("reads the older single-path file and survives a broken one", () => {
    const dir = temp();
    const file = join(dir, "workspace.json");
    writeFileSync(file, JSON.stringify({ path: dir }));
    expect(readMemory(file)).toEqual({ path: dir, recent: [dir] });
    // A file never read well before has nothing to fall back to.
    const other = join(dir, "other.json");
    writeFileSync(other, "{not json");
    expect(readMemory(other)).toEqual({ recent: [] });
  });

  it("keeps the last good list when the file is caught half written", () => {
    const dir = temp();
    const file = join(dir, "workspace.json");
    writeFileSync(file, JSON.stringify({ path: dir, recent: [dir, "/p/b", "/p/c"] }));
    expect(readMemory(file).recent).toHaveLength(3);
    for (const torn of ["", '{"recent":["/p/a"', '{"recent":[]}qua"]}']) {
      writeFileSync(file, torn);
      expect(readMemory(file).recent).toEqual([dir, "/p/b", "/p/c"]);
    }
  });

  it("applies changes made at once one after another, none lost and the file always whole", async () => {
    const dir = temp();
    const file = join(dir, "workspace.json");
    const paths = Array.from({ length: 20 }, (_, i) => `/p/${i}`);
    let torn = 0;
    let watching = true;
    // A reader holding the file open blocks rename outright on Windows, so it reads at
    // a real pace rather than in a tight loop; a torn file still stands until the next write.
    const gap = process.platform === "win32" ? setTimeout : setImmediate;
    const watcher = (async () => {
      while (watching) {
        try {
          JSON.parse(readFileSync(file, "utf8"));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") torn += 1;
        }
        await new Promise((done) => gap(done, 0));
      }
    })();
    await Promise.all(
      paths.flatMap((path) => [
        updateMemory(file, (memory) => ({ ...memory, recent: withRecent(memory.recent, path) })),
        updateMemory(file, (memory) => ({ ...memory, session: path })),
      ]),
    );
    watching = false;
    await watcher;
    expect(torn).toBe(0);
    expect(new Set(readMemory(file).recent)).toEqual(new Set(paths));
  });

  it("reopens only remembered directories that still exist", () => {
    const dir = temp();
    const memory = { path: dir, recent: [dir, join(dir, "gone")] };
    expect(mayReopen(memory, dir)).toBe(true);
    expect(mayReopen(memory, join(dir, "gone"))).toBe(false);
    expect(mayReopen(memory, tmpdir())).toBe(false);
    expect(mayReopen(memory, 42)).toBe(false);
    expect(describeRecent(memory).map((item) => item.exists)).toEqual([true, false]);
    expect(withoutRecent(memory, dir).recent).toEqual([join(dir, "gone")]);
  });
});

describe("what is remembered per project", () => {
  it("reads back when each project was last opened and its latest conversations, dropping malformed entries", () => {
    const file = join(temp(), "workspace.json");
    writeFileSync(
      file,
      JSON.stringify({
        recent: ["/a", "/b"],
        seen: { "/a": 5, "/b": "yesterday" },
        sessions: {
          "/a": [{ id: "s1", title: "修登录", updatedAt: 7, extra: true }, { id: 3 }],
          "/b": "nope",
        },
      }),
    );
    const memory = readMemory(file);
    expect(memory.seen).toEqual({ "/a": 5 });
    expect(memory.sessions).toEqual({ "/a": [{ id: "s1", title: "修登录", updatedAt: 7 }] });
  });

  it("forgets what it kept for a project once the project leaves the list", async () => {
    expect(
      pruned({
        recent: ["/a"],
        seen: { "/a": 1, "/gone": 2 },
        sessions: { "/gone": [{ id: "x", title: "", updatedAt: 1 }] },
      }),
    ).toEqual({ recent: ["/a"], seen: { "/a": 1 }, sessions: {} });
    const file = join(temp(), "workspace.json");
    writeFileSync(file, JSON.stringify({ recent: ["/a", "/b"], seen: { "/a": 1, "/b": 2 } }));
    await updateMemory(file, (now) => withoutRecent(now, "/b"));
    expect(JSON.parse(readFileSync(file, "utf8")).seen).toEqual({ "/a": 1 });
  });
});
