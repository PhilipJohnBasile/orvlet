// specs/tui.md, "Native renderer binding": the TUI's native renderer must load on every supported
// Node. Node 26 ships an experimental `node:ffi` whose OpenTUI backend rejects `usize`; the pnpm
// patch makes OpenTUI bind through koffi first. Run this file under the supported Node 26.12+ floor.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Plain ESM, so the child runs in the same Node as this test without tsx.
const childScript = `
const { createTestRenderer } = await import("@mbears/opentui-core/testing");
const { TextRenderable } = await import("@mbears/opentui-core");
const setup = await createTestRenderer({ width: 40, height: 4 });
try {
  setup.renderer.root.add(new TextRenderable(setup.renderer, { id: "probe", content: "native binding ok" }));
  await setup.renderOnce();
  process.stdout.write(JSON.stringify({ node: process.versions.node, frame: setup.captureCharFrame() }));
} finally {
  setup.renderer.destroy();
}
`;

test("the OpenTUI native renderer loads and draws in the running Node", async () => {
  const { stdout, stderr } = await execFileAsync(process.execPath, ["--input-type=module", "-e", childScript], {
    cwd: packageRoot,
    timeout: 60_000,
    env: { ...process.env, NODE_OPTIONS: "" },
  });
  const result = JSON.parse(stdout) as { node: string; frame: string };
  assert.equal(result.node, process.versions.node);
  assert.match(result.frame, /native binding ok/u);
  assert.doesNotMatch(stderr, /does not support usize/u);
  // The experimental node:ffi module was not loaded: OpenTUI bound through koffi.
  assert.doesNotMatch(stderr, /FFI is an experimental feature/u);
});

test("the OpenTUI native renderer still binds through koffi when unsafe-pointer is unavailable", async () => {
  const missingUnsafePointerScript = `
import Module from "node:module";
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "unsafe-pointer") throw new Error("Simulated missing unsafe-pointer native build");
  return origLoad.call(this, request, parent, isMain);
};
${childScript}
`;
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    ["--input-type=module", "-e", missingUnsafePointerScript],
    {
      cwd: packageRoot,
      timeout: 60_000,
      env: { ...process.env, NODE_OPTIONS: "" },
    },
  );
  const result = JSON.parse(stdout) as { node: string; frame: string };
  assert.equal(result.node, process.versions.node);
  assert.match(result.frame, /native binding ok/u);
  assert.doesNotMatch(stderr, /does not support usize/u);
  assert.doesNotMatch(stderr, /FFI is an experimental feature/u);
});

test("the patched backend order prefers koffi over node:ffi", async () => {
  const { readFile } = await import("node:fs/promises");
  const { createRequire } = await import("node:module");
  const require = createRequire(resolve(packageRoot, "package.json"));
  const entry = require.resolve("@mbears/opentui-core");
  const coreDir = dirname(entry);
  const { readdir } = await import("node:fs/promises");
  const chunks = (await readdir(coreDir)).filter((name) => /^index-.*\.js$/u.test(name));
  let source = "";
  for (const chunk of chunks) {
    const text = await readFile(resolve(coreDir, chunk), "utf8");
    if (text.includes("function loadBackend()")) source = text;
  }
  assert.ok(source, "OpenTUI's backend loader was found");
  const body = source.slice(source.indexOf("function loadBackend()"), source.indexOf("function toPointer("));
  const koffiAt = body.indexOf("createNode22Backend()");
  const nodeFfiAt = body.indexOf('requireModule2("node:ffi")');
  assert.ok(koffiAt > 0 && nodeFfiAt > 0, "both backends are still present");
  assert.ok(koffiAt < nodeFfiAt, "koffi is tried before node:ffi");
});
