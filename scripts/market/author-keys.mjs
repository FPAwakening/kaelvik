import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  generateSigningKey,
  OFFICIAL_KEYS,
  sha256Hex,
} from "../../packages/extensions/dist/index.js";

async function keyPath(id, create) {
  if (
    !/^[a-z][a-z0-9-]{0,62}$/.test(id) ||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(id) ||
    Object.hasOwn(OFFICIAL_KEYS, id)
  ) {
    throw new Error(
      "Choose a non-reserved publisher key ID: a lowercase letter followed by letters, digits or hyphens.",
    );
  }
  let dir = await realpath(homedir());
  for (const part of [".kaelvik", "market-keys"]) {
    dir = join(dir, part);
    if (create) {
      await mkdir(dir, { mode: 0o700 }).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
    }
    if (!(await lstat(dir)).isDirectory())
      throw new Error("Expected a local publisher key directory.");
  }
  return join(dir, `${id}.key`);
}

/** The secret stays in the user's private folder and is never sent to the desktop. */
export async function createAuthorKey(id) {
  const path = await keyPath(id, true);
  const key = generateSigningKey();
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(`${key.privateKey}\n`);
    await file.sync();
  } finally {
    await file.close();
  }
  console.log("Created a local signing identity. Keep a private backup of the key file.");
  console.log(
    `Private file: ${path}\nKey ID: ${id}\nEd25519: ${key.publicKey}\nSHA-256: ${sha256Hex(Buffer.from(key.publicKey, "hex"))}`,
  );
}

export async function loadAuthorKey(id, market) {
  const path = await keyPath(id, false);
  const fromRoot = relative(market, await realpath(path));
  if (!isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`)) {
    throw new Error("Keep the publisher key outside the market checkout.");
  }
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || info.size < 64 || info.size > 66) {
    throw new Error("Expected a regular local publisher key file.");
  }
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.ino !== info.ino || stat.dev !== info.dev || stat.nlink !== 1)
      throw new Error("Publisher key file changed.");
    const buffer = Buffer.alloc(67);
    const { bytesRead } = await file.read(buffer);
    return buffer.toString("utf8", 0, bytesRead).trim();
  } finally {
    await file.close();
  }
}
