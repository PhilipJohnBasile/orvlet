// Row 2685: a real Node debug session (inspector protocol) paused on a breakpoint; the hover inspector evaluates `user`
// and expands nested fields only on demand. Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/debug-hover-real-session.row2685.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDebugWorkbenchService } from "../packages/services/src/debug-workbench/debugWorkbenchService.js";
import { workbenchEnvironment } from "../packages/services/src/debug-workbench/workbenchPolicy.js";
import { createDebugInspector } from "../packages/ui/src/file-editor/codemirror/debugInspector.js";

test("the hover inspector on a paused real session evaluates and expands nested fields on demand", { timeout: 60_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-hover-ws-"));
  const data = await mkdtemp(join(tmpdir(), "orvlet-hover-data-"));
  await writeFile(join(root, "p.js"), "const user = { name: 'Ada', address: { city: 'London', zip: 'N1' }, tags: ['a', 'b'] };\nfunction f() {\n  return user.name;\n}\nf();\n");
  const workspace = { workspacePath: root };
  const debug = createDebugWorkbenchService({ dataRoot: () => data, isFolderTrusted: async () => true, environment: async () => workbenchEnvironment(process.env, undefined) });
  try {
    await debug.toggleBreakpoint({ workspace, path: "p.js", line: 3 });
    const { sessionId } = await debug.launch({ workspace, program: "p.js" });
    const deadline = Date.now() + 30_000;
    let session = (await debug.getState({ workspace })).session;
    while (!(session && session.frames.length > 0) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      session = (await debug.getState({ workspace })).session;
    }
    assert.ok(session && session.frames.length > 0, "the program stopped on the breakpoint");
    assert.equal(session.id, sessionId);
    const inspector = createDebugInspector(debug, workspace, session);
    const value = await inspector.evaluate("user");
    assert.ok(value.variablesReference > 0, "an object has fields to expand");
    // Nothing below the top level has been fetched; expanding is one `variables` call per level.
    const fields = await inspector.children(value.variablesReference);
    assert.deepEqual(fields.map((field) => field.name).filter((name) => ["name", "address", "tags"].includes(name)).sort(), ["address", "name", "tags"]);
    assert.equal(fields.find((field) => field.name === "name")?.value, '"Ada"');
    const address = fields.find((field) => field.name === "address");
    assert.ok(address && address.variablesReference > 0, "the nested object can be expanded");
    const nested = await inspector.children(address.variablesReference);
    assert.equal(nested.find((field) => field.name === "city")?.value, '"London"');
    assert.equal((await inspector.evaluate("user.address.zip")).value, '"N1"');
    await debug.stop({ workspace, sessionId });
  } finally {
    await debug.disposeAllAndWait();
    await rm(root, { recursive: true, force: true });
    await rm(data, { recursive: true, force: true });
  }
});
