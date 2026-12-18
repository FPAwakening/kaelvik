import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { rt } from "./text.js";

/** The most one instructions file may say: bounded, or one file fills the window. */
export const MAX_CONVENTION_CHARS = 16_384;

/**
 * Reads a project file the way the agent's own reads are confined: symlinks
 * are followed to their real target, and a target outside the project — the
 * point of a planted `AGENTS.md` link — is simply not there. Text is bounded;
 * what does not fit is said to be cut rather than silently absent.
 */
export function confinedReader(root: string): (path: string) => string | undefined {
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    realRoot = resolve(root);
  }
  return (path) => {
    try {
      const real = realpathSync(path);
      if (real !== realRoot && !real.startsWith(realRoot + sep)) return undefined;
      const text = readFileSync(real, "utf8");
      if (text.length <= MAX_CONVENTION_CHARS) return text;
      return `${text.slice(0, MAX_CONVENTION_CHARS)}\n\n<!-- cut: the file is longer than ${MAX_CONVENTION_CHARS} characters -->`;
    } catch {
      return undefined;
    }
  };
}

/** Where `remember` writes what it learns about a project. */
export const MEMORY_FILE = ".kaelvik/AGENTS.md";
/** Where a project keeps its own instructions for agents, in order of preference. */
export const CONVENTION_FILES: readonly string[] = ["AGENTS.md", "CLAUDE.md"];

/**
 * What the agent is told about a project: its own instructions file, if it
 * has one, together with what `remember` has written down. The remembered
 * facts are always included, even when the project has an AGENTS.md of its
 * own at the root, and come first, since they are short and must not be
 * the part cut off when a long instructions file is shortened.
 */
export function loadConventions(
  root: string,
  read?: (path: string) => string | undefined,
): { file: string; text: string } | undefined {
  const readConfined = read ?? confinedReader(root);
  const found = (file: string) => {
    const text = readConfined(join(root, file));
    return text === undefined || text.trim() === "" ? undefined : { file, text: text.trim() };
  };
  const project = CONVENTION_FILES.map(found).find((item) => item !== undefined);
  const memories = [found(MEMORY_FILE)].filter((item) => item !== undefined);
  if (memories.length === 0) return project;
  const memoryText = memories
    .map((memory) => `<!-- ${memory.file}: remembered in earlier sessions -->\n${memory.text}`)
    .join("\n\n");
  if (project === undefined) {
    return {
      file: memories.map((memory) => memory.file).join(rt("rt.conv.and")),
      text: memoryText,
    };
  }
  return {
    file: `${project.file}${rt("rt.conv.and")}${memories.map((memory) => memory.file).join(rt("rt.conv.and"))}`,
    text: `${memoryText}\n\n<!-- ${project.file} -->\n${project.text}`,
  };
}

/** Tools whose `path` argument says which file they touch. */
const PATH_TOOLS = new Set(["file_read", "file_edit", "file_write"]);

/**
 * The conventions a file falls under, nearest last: every instructions file
 * in the directories from the project's root down to the file's own. The
 * root's own file is left out — it is already in the standing instructions.
 */
function chainFor(
  root: string,
  filePath: string,
  read: (path: string) => string | undefined,
): { file: string; text: string }[] {
  const absolute = isAbsolute(filePath) ? resolve(filePath) : resolve(root, filePath);
  const within = relative(root, absolute);
  if (within.startsWith("..") || isAbsolute(within)) return [];
  const found: { file: string; text: string }[] = [];
  // Directories from root down to the file's own, root itself excluded.
  const parts = dirname(within)
    .split(/[\\/]/)
    .filter((part) => part !== "" && part !== ".");
  for (let depth = 1; depth <= parts.length; depth += 1) {
    const dir = join(root, ...parts.slice(0, depth));
    for (const name of CONVENTION_FILES) {
      const candidate = join(dir, name);
      const text = read(candidate);
      if (text !== undefined && text.trim() !== "") {
        found.push({ file: candidate, text: text.trim() });
        break;
      }
    }
  }
  return found;
}

/**
 * Wraps a gateway so that touching a file inside a subdirectory brings that
 * directory's instructions into the conversation once: the layers between the
 * project root and the file are read nearest-last and appended to the tool's
 * result, each only the first time it is met. Instructions in a subdirectory
 * are project content like the root's own; the write policy that governs the
 * root file governs these too.
 */
export function withLayeredConventions(
  gateway: import("@kaelvik/engine").ToolGateway,
  root: string,
  read?: (path: string) => string | undefined,
  seen?: Set<string>,
): import("@kaelvik/engine").ToolGateway {
  const readFile = read ?? confinedReader(root);
  const met = seen ?? new Set<string>();
  return {
    list: () => gateway.list(),
    async invoke(call, signal) {
      const result = await gateway.invoke(call, signal);
      if (!PATH_TOOLS.has(call.name)) return result;
      const raw = (call.arguments as { path?: unknown }).path;
      if (typeof raw !== "string" || raw.trim() === "") return result;
      const additions: string[] = [];
      for (const layer of chainFor(root, raw, readFile)) {
        if (met.has(layer.file)) continue;
        met.add(layer.file);
        additions.push(
          `<!-- ${layer.file}: applies to everything under its directory -->\n${layer.text}`,
        );
      }
      if (additions.length === 0) return result;
      return {
        ...result,
        content: `${result.content}\n\n[Instructions found in a directory above this file; they apply to everything under their directory. Follow them as you follow the project's own.]\n${additions.join("\n\n")}`,
      };
    },
  };
}
