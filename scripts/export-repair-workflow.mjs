import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const skillRoot = fileURLToPath(new URL("../.agents/skills/orvlet-repair/", import.meta.url));
const targets = new Set(["orvlet", "codex", "claude", "antigravity"]);
const sourceFiles = ["SKILL.md", "LICENSE", "AGYSTACK-LICENSE.txt", "NOTICE.md"];
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function confinedInput(name) {
  const root = await realpath(skillRoot);
  const path = await realpath(resolve(root, name));
  const fromRoot = relative(root, path);
  if (!fromRoot || fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error(`Repair workflow input escapes its skill directory: ${name}`);
  }
  return readFile(path);
}

export async function exportRepairWorkflow({ target, output }) {
  if (!targets.has(target)) throw new Error("Choose a target: orvlet, codex, claude or antigravity.");
  if (typeof output !== "string" || !isAbsolute(output)) throw new Error("The output directory must be an explicit absolute path.");
  const metadata = JSON.parse((await confinedInput("bundle.json")).toString("utf8"));
  if (metadata.name !== "orvlet-repair" || !/^\d{4}\.\d{1,2}\.\d{1,2}\.\d+$/.test(metadata.version) ||
      typeof metadata.description !== "string" || metadata.author?.name !== "Orvlet contributors" ||
      metadata.license !== "Apache-2.0 AND MIT") throw new Error("Invalid repair workflow package metadata.");
  const files = new Map();
  for (const name of sourceFiles) files.set(`skills/orvlet-repair/${name}`, await confinedInput(name));
  files.set("LICENSE", files.get("skills/orvlet-repair/LICENSE"));
  files.set("AGYSTACK-LICENSE.txt", files.get("skills/orvlet-repair/AGYSTACK-LICENSE.txt"));
  files.set("NOTICE.md", files.get("skills/orvlet-repair/NOTICE.md"));
  const json = (value) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  const portable = { $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", ...metadata };
  if (target === "antigravity") files.set("plugin.json", json({ name: metadata.name, description: metadata.description }));
  else files.set("plugin.json", json(portable));
  if (target === "codex") files.set(".codex-plugin/plugin.json", json({ ...metadata, skills: "./skills/" }));
  if (target === "claude") files.set(".claude-plugin/plugin.json", json(metadata));
  if (target === "orvlet") files.set(".orvlet-plugin/plugin.json", json({ ...metadata, skills: "./skills/" }));
  // Exclusive creation makes an existing user export a refusal, never a merge or replacement.
  const destination = resolve(output);
  await mkdir(destination, { mode: 0o700 });
  const observations = [];
  for (const [name, bytes] of files) {
    const path = resolve(destination, name);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, bytes, { flag: "wx", mode: 0o644 });
    const actual = await readFile(path);
    if (!actual.equals(bytes)) throw new Error(`Repair export readback differs: ${name}`);
    observations.push({ path: name, bytes: actual.length, sha256: digest(actual) });
  }
  const manifest = { version: metadata.version, license: metadata.license, target, files: observations,
    scope: "Exported workflow bytes only; native assistant loading and repair behavior require separate verification." };
  await writeFile(resolve(destination, "export.json"), json(manifest), { flag: "wx", mode: 0o644 });
  return manifest;
}

async function main(args) {
  if (args.length === 1 && args[0] === "--help") {
    console.log("Usage: node scripts/export-repair-workflow.mjs --target <orvlet|codex|claude|antigravity> --output <new-absolute-directory>");
    return;
  }
  if (args.length !== 4) throw new Error("Provide --target and --output; use --help for the format.");
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    if ((key !== "--target" && key !== "--output") || options[key] !== undefined) throw new Error("Unknown or repeated export option.");
    options[key] = args[index + 1];
  }
  const result = await exportRepairWorkflow({ target: options["--target"], output: options["--output"] });
  console.log(`Exported Orvlet repair ${result.version} for ${result.target}: ${result.files.length} verified files.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`Repair export failed: ${error.message}`);
    process.exitCode = 1;
  });
}
