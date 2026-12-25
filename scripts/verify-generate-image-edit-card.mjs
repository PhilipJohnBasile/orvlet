// Builds a static page with the real GenerateImage transcript card (tests/fixtures/
// generate-image-edit-card.renderer.tsx) and the app's styles, for a browser check of an image
// edit's before/after previews (specs/orvlet-engine-image-editing.md, "Transcript").
// Usage: node scripts/verify-generate-image-edit-card.mjs <folder with table.png, table-mask.png, table-apple.png>
// Prints the folder holding index.html; open it in a browser. Nothing runs a server.
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const desktopRequire = createRequire(join(root, "packages/desktop/package.json"));
const { build } = await import(desktopRequire.resolve("vite"));
const { default: react } = await import(desktopRequire.resolve("@vitejs/plugin-react"));
const { default: tailwindcss } = await import(desktopRequire.resolve("@tailwindcss/vite"));

const images = process.argv[2];
if (!images) throw new Error("Usage: node scripts/verify-generate-image-edit-card.mjs <folder with the PNGs>");
const workspace = "/fixture/workspace";
const fixtureImages = {};
for (const [name, file] of [["art/table.png", "table.png"], ["art/table-mask.png", "table-mask.png"], ["art/table-apple.png", "table-apple.png"]]) {
  fixtureImages[`${workspace}/${name}`] = (await readFile(join(images, file))).toString("base64");
}
const directory = await mkdtemp(join(tmpdir(), "orvlet-generate-image-edit-card-"));
await build({
  configFile: false,
  root: join(root, "packages/desktop"),
  base: "./",
  logLevel: "warn",
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": join(root, "packages/ui/src") } },
  define: { "process.env.NODE_ENV": '"production"' },
  build: {
    outDir: directory,
    emptyOutDir: false,
    minify: false,
    cssCodeSplit: false,
    lib: {
      entry: join(root, "tests/fixtures/generate-image-edit-card.renderer.tsx"),
      name: "GenerateImageEditCardFixture",
      formats: ["iife"],
      fileName: () => "renderer.js",
      cssFileName: "renderer",
    },
  },
});
await writeFile(join(directory, "fixture-data.js"), `window.generateImageEditFixture = ${JSON.stringify({ workspace, images: fixtureImages })};\n`);
await writeFile(
  join(directory, "index.html"),
  `<!doctype html><html lang="en" class="dark"><head><meta charset="utf-8"><title>GenerateImage edit card</title>` +
    `<link rel="stylesheet" href="renderer.css"></head><body class="bg-background text-foreground">` +
    `<div id="root"></div><script src="fixture-data.js"></script><script src="renderer.js"></script></body></html>\n`,
);
console.log(directory);
