// Run only in the coordinator's serialized Electron slot. Every build/output is disposable.
// --picker=controlled qualifies real Chromium frames + UI + IPC/write, including controlled
// picker cancellation/failure. --picker=native additionally requires actual OS-picker completion.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const mode = process.argv.find((value) => value.startsWith("--picker="))?.split("=")[1];
assert.ok(
  mode === "native" || mode === "controlled",
  "choose --picker=native or --picker=controlled explicitly",
);
for (const tool of ["webpmux", "dwebp"]) {
  const probe = spawnSync(tool, ["-version"], { stdio: "ignore" });
  assert.ok(
    !probe.error && probe.status === 0,
    `${tool} must already be installed; no installation is performed`,
  );
}
const directory = await mkdtemp(join(tmpdir(), `orvlet-row1262-${mode}-`));
await mkdir(join(directory, "exports"));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sourceHashes = {};
const bundles = {};
for (const [name, extension, platform, format] of [
  ["electron", "ts", "node", "cjs"],
  ["preload", "ts", "node", "cjs"],
  ["renderer", "tsx", "browser", "iife"],
]) {
  const outfile = join(directory, `${name}.js`);
  const result = await build({
    entryPoints: [join(root, `tests/fixtures/terminal-recording-webp.${name}.${extension}`)],
    outfile,
    bundle: true,
    platform,
    format,
    metafile: true,
    external: platform === "node" ? ["electron"] : [],
    plugins: [
      {
        name: "capture-exact-source-bytes",
        setup(api) {
          api.onResolve({ filter: /^@orvlet\/shared$/ }, () => ({
            path: join(root, "packages/shared/src/index.ts"),
          }));
          api.onLoad({ filter: /\.(?:[cm]?[jt]s|[jt]sx|json|css)$/ }, async ({ path }) => {
            const bytes = await readFile(path);
            const extension = path.split(".").at(-1);
            const loader = ["ts", "tsx", "jsx", "json", "css"].includes(extension)
              ? extension
              : "js";
            sourceHashes[relative(root, path)] = hash(bytes);
            return { contents: bytes, loader, resolveDir: dirname(path) };
          });
        },
      },
    ],
    tsconfig: join(root, "packages/ui/tsconfig.json"),
    logLevel: "error",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  for (const input of Object.keys(result.metafile.inputs)) {
    const path = resolve(input);
    const key = relative(root, path);
    assert.equal(
      sourceHashes[key],
      hash(await readFile(path)),
      `source changed during fixture build: ${key}`,
    );
  }
  for (const output of Object.keys(result.metafile.outputs)) {
    const path = resolve(output);
    bundles[relative(directory, path)] = { path, sha256: hash(await readFile(path)) };
  }
}
sourceHashes["scripts/verify-terminal-recording-webp.mjs"] = hash(
  await readFile(fileURLToPath(import.meta.url)),
);
await writeFile(
  join(directory, "index.html"),
  `<!doctype html><html lang="en"><meta charset="utf-8"><title>Orvlet terminal WebP acceptance</title><link rel="stylesheet" href="renderer.css"><style>body{font:14px system-ui;background:#15191d;color:#edf3f6;margin:24px}button{padding:8px;margin:4px;border:1px solid #718590;border-radius:6px;color:inherit;background:#29343b;cursor:pointer}button:disabled{opacity:.45}[role=dialog]{position:fixed;inset:10%;padding:24px;background:#1c242a;border:1px solid #819aa7;z-index:20}[role=menu]{background:#29343b;padding:12px;z-index:30}[role=menuitem]{padding:5px;cursor:pointer}.text-ui-xl{font-size:22px}.text-ui-base{font-size:14px}.text-ui-sm{font-size:12px}</style><div id="root"></div><script src="renderer.js"></script></html>`,
);
bundles["index.html"] = {
  path: join(directory, "index.html"),
  sha256: hash(await readFile(join(directory, "index.html"))),
};
await writeFile(
  join(directory, "source-before.json"),
  JSON.stringify({ sourceHashes, bundles }, null, 2) + "\n",
);
console.log(`Row 1262 isolated fixture: ${directory}`);
console.log(`Native picker output directory: ${join(directory, "exports")}`);
if (process.argv.includes("--build-only")) process.exit(0);
await new Promise((resolveRun, reject) => {
  const child = spawn(
    require("electron"),
    ["--use-mock-keychain", join(directory, "electron.js")],
    {
      stdio: "inherit",
      detached: false,
      env: {
        ...process.env,
        ORVLET_RECORDING_WEBP_DIRECTORY: directory,
        ORVLET_RECORDING_WEBP_PICKER: mode,
      },
    },
  );
  // Touch only this fixture's child, never any shared app/build/native job.
  const timer = setTimeout(() => {
    child.kill("SIGTERM");
    reject(new Error("Row 1262 fixture exceeded its 240-second deadline"));
  }, 240_000);
  child.once("error", (error) => {
    clearTimeout(timer);
    reject(error);
  });
  child.once("exit", (code, signal) => {
    clearTimeout(timer);
    if (code === 0) resolveRun();
    else reject(new Error(`Row 1262 fixture exited ${code ?? signal}`));
  });
});
for (const [key, expected] of Object.entries(sourceHashes))
  assert.equal(
    hash(await readFile(join(root, key))),
    expected,
    `source changed during acceptance: ${key}`,
  );
for (const bundle of Object.values(bundles))
  assert.equal(
    hash(await readFile(bundle.path)),
    bundle.sha256,
    `fixture bundle changed: ${bundle.path}`,
  );
const receiptPath = join(directory, "receipt.json");
const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
assert.equal(receipt.verified, true);
assert.equal(receipt.pickerMode, mode);
receipt.provenance = {
  sourceHashes,
  bundles,
  executable: { path: require("electron"), sha256: hash(await readFile(require("electron"))) },
  sourceAndBundlesUnchanged: true,
};
await writeFile(receiptPath, JSON.stringify(receipt, null, 2) + "\n");
console.log(`Row 1262 ${mode} receipt: ${receiptPath}`);
