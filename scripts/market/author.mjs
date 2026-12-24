// Portable v1 author CLI. A package contains data, never a user-defined runtime.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";
import desktop from "../../apps/desktop/package.json" with { type: "json" };
import {
  buildMarket,
  defaultFetcher,
  EXTENSION_POINTS,
  ExtensionManager,
  generateSigningKey,
  PERMISSIONS_BY_TYPE,
  PIXEL_PNG,
  readPackageSource,
  resolveSources,
  sha256Hex,
  submissionChannel,
  validateUnsignedManifest,
} from "../../packages/extensions/dist/index.js";
import { createAuthorKey } from "./author-keys.mjs";
import { publish } from "./publish.mjs";

const usage = `Local only. No network, upload, desktop install or permanent trust changes.
  pnpm market init <new-folder> [--id publisher.slug] [--name ...] [--author ...]
                   [--type skill|theme|hero-card|mcp|hook|subagent|sop] [--description ...]
  pnpm market check <folder>      Validate source without signing or writing a package.
  pnpm market submit <folder> <new-submission.json>
      Prepare a local attachment for a maintainer to review. No network or signing.
  pnpm market preview <folder>    Rehearse signing, install and load in a disposable profile.
  pnpm market keygen <key-id>     Create a publisher identity once in your private home folder.
  pnpm market publish <market> --author-key <key-id>
      Build locally with that identity. Nothing is uploaded.
  pnpm market publish <market> --key-id publisher-key [--name ...]
      Build signed files under <market> from <market>/packages/*.
      Set KAELVIK_MARKET_KEY_FILE outside the checkout; never commit a private key.

Example: pnpm market init my-market/packages/acme.notes
         pnpm market preview my-market/packages/acme.notes`;

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

function template(type, slug, description) {
  switch (type) {
    case "skill":
      return {
        "SKILL.md": `---\nname: ${slug}\ndescription: ${description}\n---\n\nSummarize the supplied notes as decisions, open questions and next steps.\nList an owner or deadline only when the notes explicitly provide one.\n`,
      };
    case "theme":
      return { "theme.json": json({ accent: { colour: "#216b61", ink: "#ffffff" } }) };
    case "hero-card":
      return {
        "hero.json": json({
          title: "Welcome",
          sub: "What would you like to work on?",
          defaultArt: "dot",
          artwork: [{ id: "dot", label: "Dot", file: "dot.png" }],
        }),
        "dot.png": PIXEL_PNG,
      };
    case "mcp":
      return { "mcp.json": json({ serverId: "configured-server-id", tools: ["search"] }) };
    case "hook":
      return {
        "hook.json": json({
          event: "before_tool",
          tools: ["file_delete"],
          effect: "deny",
          reason: "Review file removal separately.",
        }),
      };
    case "subagent":
      return {
        "agent.json": json({
          name: slug,
          description: description,
          instructions:
            "Investigate project files and return findings supported by file paths and line numbers.",
          tools: ["file_read", "file_list", "file_search"],
        }),
      };
    case "sop":
      return { "procedure.json": json({ procedureId: "fix-defect" }) };
    default:
      throw new Error("--type must be skill, theme, hero-card, mcp, hook, subagent or sop");
  }
}

async function init(dir, values) {
  const folder = basename(dir);
  const id = values.id ?? (folder.includes(".") ? folder : `local.${folder}`);
  const type = values.type ?? "skill";
  const slug = id.split(".").at(-1);
  const description =
    values.description ?? (type === "skill" ? "Organize meeting notes into next steps." : slug);
  if (Object.values(values).some((value) => !value.trim() || /[\r\n]/.test(value))) {
    throw new Error("Use non-empty, single-line metadata.");
  }
  const files = template(type, slug, description);
  const source = {
    id,
    name: values.name ?? slug,
    version: "1.0.0",
    type,
    description,
    author: { name: values.author ?? id.split(".")[0] },
    engines: { kaelvik: ">=0.0.0" },
    permissions: PERMISSIONS_BY_TYPE[type],
    entry: Object.keys(files)[0],
  };
  const checked = validateUnsignedManifest({
    ...source,
    manifestVersion: 1,
    files: Object.entries(files).map(([path, data]) => ({
      path,
      sha256: sha256Hex(data),
      size: Buffer.byteLength(data),
    })),
  });
  if (!checked.ok) {
    const hint = checked.errors.some((error) => error.startsWith("$.id:"))
      ? "Use --id publisher.slug. "
      : "";
    throw new Error(hint + checked.errors.join("; "));
  }

  // Only create a fresh leaf. Re-running init must never overwrite an author's work.
  await mkdir(dirname(dir), { recursive: true });
  await mkdir(dir);
  for (const [path, data] of Object.entries({ "extension.json": json(source), ...files })) {
    await writeFile(join(dir, path), data, { flag: "wx" });
  }
  console.log(`Created ${id}. Edit ${source.entry}, then run pnpm market preview "${dir}"`);
}

function describe(manifest) {
  console.log(
    `${manifest.id}@${manifest.version}  ${manifest.type}  ${manifest.permissions.join(", ")}`,
  );
  console.log(
    stripVTControlCharacters(`${manifest.name} · ${manifest.author.name}\n${manifest.description}`),
  );
  for (const file of manifest.files) console.log(`  ${file.path}  ${file.size} bytes`);
  if (!EXTENSION_POINTS[manifest.type].available)
    console.log("Reserved: not active in the desktop.");
}

async function preview(dir) {
  const temp = resolve(tmpdir());
  const root = await mkdtemp(join(temp, "kaelvik-preview-"));
  try {
    // This key exists only for this rehearsal, never in the user's desktop or market.
    const key = generateSigningKey();
    const out = join(root, "market");
    const index = await buildMarket({
      packages: [dir],
      out,
      name: "Preview",
      key: { id: "preview", privateKey: key.privateKey },
    });
    const source = {
      id: "preview",
      name: index.name,
      url: pathToFileURL(join(out, "index.json")).href,
      keys: { preview: key.publicKey },
    };
    const base = new URL(".", source.url).href;
    const manager = new ExtensionManager({
      dir: join(root, "profile"),
      appVersion: desktop.version,
      rules: () => resolveSources({ environment: [source] }),
      fetch: (url, limit) => {
        if (!new URL(url).href.startsWith(base)) throw new Error("Expected a local preview file");
        return defaultFetcher(url, limit);
      },
    });
    const [entry] = index.extensions;
    const installed = await manager.install(source.id, entry.id, entry.sha256);
    if (installed.status !== "active") throw new Error(installed.reason ?? installed.status);
    const [loaded] = await manager.active(installed.type);
    if (!loaded) throw new Error("Package failed verification on reload");
    console.log(
      `Local rehearsal passed (Kaelvik ${desktop.version}). No desktop changes or upload.`,
    );
    describe(loaded.manifest);
    const text = typeof loaded.content === "string" ? loaded.content : json(loaded.content);
    console.log(stripVTControlCharacters(text.slice(0, 4000)) + (text.length > 4000 ? "\n…" : ""));
  } finally {
    if (dirname(root) === temp && basename(root).startsWith("kaelvik-preview-")) {
      await rm(root, { recursive: true, force: true });
    }
  }
}

async function main([command, ...args]) {
  if (!command || command === "--help" || command === "-h" || args.includes("--help")) {
    return console.log(usage);
  }
  if (command === "publish") return publish(args);
  if (command === "submit") {
    if (args.length !== 2) throw new Error(usage);
    const { prepareSubmission } = await import("./community.mjs");
    const bundle = await prepareSubmission(resolve(args[0]), resolve(args[1]));
    console.log(
      `Prepared ${bundle.id}@${bundle.version}\nCatalog: ${submissionChannel(bundle.type)}\nSHA-256: ${bundle.packageDigest}\nNo files were uploaded.`,
    );
    return;
  }
  if (command === "keygen" && args.length === 1) return createAuthorKey(args[0]);
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options:
      command === "init"
        ? {
            id: { type: "string" },
            type: { type: "string" },
            name: { type: "string" },
            author: { type: "string" },
            description: { type: "string" },
          }
        : {},
  });
  if (positionals.length !== 1) throw new Error(usage);
  const dir = resolve(positionals[0]);
  if (command === "init") return init(dir, values);
  if (command === "check") {
    const manifest = await readPackageSource(dir);
    console.log("Source valid. No signing or upload.");
    return describe(manifest);
  }
  if (command === "preview") return preview(dir);
  throw new Error(usage);
}

main(process.argv.slice(2)).catch((error) => {
  console.error(stripVTControlCharacters(error.message));
  process.exitCode = 1;
});
