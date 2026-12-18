import { copyFile, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type { CustomArt } from "../shared.js";

const TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};
const MAX_BYTES = 12 * 1024 * 1024;

/**
 * Pictures the user added for the hero card. They are copied into the
 * application's own data folder and never leave this machine.
 */
export async function listArt(dir: string): Promise<CustomArt[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const images = names.filter((name) => extname(name).toLowerCase() in TYPES).sort();
  return Promise.all(
    images.map(async (name) => {
      const type = TYPES[extname(name).toLowerCase()];
      const label = basename(name, extname(name)).replace(/^\d+-/, "");
      const data = (await readFile(join(dir, name))).toString("base64");
      return { id: name, label, src: `data:${type};base64,${data}` };
    }),
  );
}

export async function importArt(dir: string, files: readonly string[]): Promise<CustomArt[]> {
  await mkdir(dir, { recursive: true });
  for (const [index, file] of files.entries()) {
    const extension = extname(file).toLowerCase();
    if (!(extension in TYPES) || (await stat(file)).size > MAX_BYTES) continue;
    // The stored name keeps a readable label but none of the original path.
    const label =
      basename(file, extname(file))
        .replace(/[^\p{L}\p{N}_-]+/gu, "_")
        .slice(0, 32) || "image";
    await copyFile(file, join(dir, `${Date.now() + index}-${label}${extension}`));
  }
  return listArt(dir);
}

export async function removeArt(dir: string, id: string): Promise<CustomArt[]> {
  // Only a name that is actually in the folder is accepted, so an id can never point elsewhere.
  if ((await listArt(dir)).some((art) => art.id === id)) {
    await rm(join(dir, id), { force: true });
  }
  return listArt(dir);
}
