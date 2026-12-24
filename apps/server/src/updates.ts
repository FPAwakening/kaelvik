import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { Controller, Get, Inject, Param, Res } from "@nestjs/common";
import { ApiError } from "./errors.js";

/** Where the update feed's files live, for the controller to find them. */
export const UPDATES_ROOT = Symbol("updates root");

/** One file in the feed: a plain name, never a path. Spaces are fine — electron-builder puts them in `Kaelvik Setup x.y.z.exe` — slashes never. */
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._+ -]{0,200}$/;

const TYPES: Record<string, string> = {
  ".yml": "text/yaml",
  ".blockmap": "application/octet-stream",
  ".exe": "application/octet-stream",
  ".zip": "application/octet-stream",
  ".dmg": "application/octet-stream",
  ".AppImage": "application/octet-stream",
};

/**
 * The offline update feed: an administrator drops release files into
 * `<dataDir>/updates` and every desktop pulls them from the address it
 * already knows. Anything in the directory is public — it is a share for
 * machines that cannot reach the outside at all, so nothing but names the
 * feed itself uses may be fetched.
 */
@Controller("updates")
export class UpdatesController {
  constructor(@Inject(UPDATES_ROOT) private readonly root: string) {}

  @Get(":name")
  file(
    @Param("name") name: string,
    @Res() reply: { header(k: string, v: string): unknown; send(body: unknown): unknown },
  ): unknown {
    if (!NAME.test(name)) throw new ApiError(404, "not_found", "No such file.");
    const root = resolve(this.root);
    mkdirSync(root, { recursive: true });
    const path = join(root, name);
    if (!existsSync(path) || !statSync(path).isFile()) {
      throw new ApiError(404, "not_found", "No such file.");
    }
    const type = TYPES[name.slice(name.lastIndexOf("."))] ?? "application/octet-stream";
    reply.header("content-type", type);
    reply.header("cache-control", "no-cache");
    return reply.send(createReadStream(path));
  }
}
