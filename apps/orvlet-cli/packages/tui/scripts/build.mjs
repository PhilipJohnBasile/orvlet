import { TUI_RASTER_VERSION as rendererVersion } from "../src/app-markdown-raster.ts";
import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir, rm, readdir, realpath } from "node:fs/promises";
import { dirname, basename, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const tuiDirectory = resolve(import.meta.dirname, "..");
const firstParty = new Set([tuiDirectory, resolve(tuiDirectory, "../../../../packages/shared")]);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Every package in the emitted browser closure must carry its installed redistribution notices. */
export async function collectRendererLicenses(inputs, workingDirectory) {
  const packages = new Map();
  dependency: for (const input of inputs) {
    let directory = dirname(await realpath(resolve(workingDirectory, input)));
    for (let depth = 0; depth < 20; depth++, directory = dirname(directory)) {
      let manifest;
      try { manifest = JSON.parse(await readFile(resolve(directory, "package.json"), "utf8")); }
      catch (error) {
        if (error.code !== "ENOENT") throw error;
        if (directory === dirname(directory) || basename(directory) === "node_modules") break;
        continue;
      }
      if (firstParty.has(directory)) continue dependency;
      if (!manifest.name || !manifest.version) throw new Error("Unidentified renderer dependency");
      if (packages.has(manifest.name + "@" + manifest.version)) continue dependency;
      const names = (await readdir(directory)).filter((name) => /^(?:licen[sc]e|copying|notice)(?:[.-].*)?$/i.test(name));
      if (!names.length) throw new Error("Renderer package has no redistribution notice: " + manifest.name);
      const notices = await Promise.all(names.sort().map(async (name) => ({ name, bytes: await readFile(resolve(directory, name)) })));
      packages.set(manifest.name + "@" + manifest.version, notices);
      continue dependency;
    }
    throw new Error("Unidentified renderer dependency");
  }
  return packages;
}
export async function writeRendererManifest(directory, packages) {
  const noticeLines = ["Offline Markdown renderer redistribution notices.", ""];
  for (const [name, notices] of [...packages].sort(([a], [b]) => a.localeCompare(b))) {
    noticeLines.push("## " + name);
    for (const notice of notices) noticeLines.push("### " + notice.name, notice.bytes.toString("utf8"), "");
  }
  await mkdir(resolve(directory, "licenses"), { recursive: true });
  await writeFile(resolve(directory, "licenses/NOTICE.txt"), noticeLines.join("\n"));
  const files = [];
  async function visit(folder) {
    for (const entry of (await readdir(folder, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = resolve(folder, entry.name);
      if (entry.isDirectory()) { await visit(path); continue; }
      if (!entry.isFile() || basename(path) === "manifest.json") continue;
      const name = relative(directory, path).split(sep).join("/");
      const bytes = await readFile(path);
      const extension = name.split(".").at(-1);
      const contentType = { html: "text/html", js: "text/javascript", css: "text/css",
        woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", txt: "text/plain" }[extension];
      if (!contentType) throw new Error("Unexpected renderer asset extension");
      files.push({ path: name, bytes: bytes.byteLength, sha256: digest(bytes), contentType });
    }
  }
  await visit(directory);
  const manifest = { version: 1, rendererVersion, files };
  await writeFile(resolve(directory, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}
export async function buildMarkdownRenderer(directory = tuiDirectory) {
  const output = resolve(directory, "dist/markdown-renderer");
  await rm(output, { recursive: true, force: true });
  await mkdir(output, { recursive: true });
  const result = await build({
    absWorkingDir: directory, entryPoints: [resolve(directory, "src/markdown-renderer-page.ts")],
    outfile: resolve(output, "browser.js"), bundle: true, format: "iife", platform: "browser",
    target: "chrome120", metafile: true, minify: true, legalComments: "eof",
    loader: { ".woff": "file", ".woff2": "file", ".ttf": "file" }, assetNames: "fonts/[name]-[hash]",
    logLevel: "info",
  });
  // No external imports/chunks are permitted: everything is local, manifest-hashed and shipped by SEA.
  if (Object.values(result.metafile.outputs).some((file) => file.imports.some((item) => item.external))) {
    throw new Error("Offline renderer contains an external dependency");
  }
  const packages = await collectRendererLicenses(Object.keys(result.metafile.inputs), directory);
  await writeFile(resolve(output, "browser.css"),
    "html,body{margin:0;padding:0}#render{box-sizing:border-box;padding:8px;overflow:hidden}" +
    "#render math[display=block]{margin:0;font-family:math}");
  const scriptIntegrity = "sha256-" + createHash("sha256").update(await readFile(resolve(output, "browser.js"))).digest("base64");
  await writeFile(resolve(output, "index.html"),
    '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="browser.css">' +
    '</head><body><div id="render"></div><script src="browser.js" integrity="' + scriptIntegrity + '"></script></body></html>');
  return writeRendererManifest(output, packages);
}
export async function buildTui() {
  const manifest = JSON.parse(await readFile(resolve(tuiDirectory, "package.json"), "utf8"));
  await buildMarkdownRenderer();
  await build({
    entryPoints: [resolve(tuiDirectory, "src/index.ts")], outfile: resolve(tuiDirectory, "dist/index.js"),
    bundle: true,
    external: Object.keys(manifest.dependencies).filter((name) => !name.startsWith("@orvlet/")),
    format: "esm", platform: "node", target: "node22", sourcemap: true, logLevel: "info",
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await buildTui();
