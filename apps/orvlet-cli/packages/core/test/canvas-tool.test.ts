// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/canvas-tool.test.ts
// Parity ledger row 2708 (interactive canvases shared by user and agent, specs/canvases.md).
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CANVAS_TOOL_NAME } from "@orvlet/contracts";
import { builtInTools } from "../src/tool/handlers/index.js";
import { canvasToolEntry, resolveCanvasPath } from "../src/tool/handlers/canvas.js";

function canvas(title: string, tabs: number) {
  return JSON.stringify({
    version: 1,
    id: `doc-${title}`,
    title,
    tabs: Array.from({ length: tabs }, (_, index) => ({
      id: `t${index + 1}`,
      title: `Tab ${index + 1}`,
      html: `<h1>Tab ${index + 1}</h1>`,
    })),
    comments: [],
  });
}

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-canvas-"));
  await mkdir(join(root, "canvases"), { recursive: true });
  await writeFile(join(root, "canvases", "plan.orvdoc.json"), canvas("Plan", 2));
  await writeFile(join(root, "canvases", "notes.orvdoc.json"), canvas("Notes", 1));
  await writeFile(join(root, "canvases", "readme.md"), "# not a canvas\n");
  await writeFile(join(root, "root.orvdoc.json"), canvas("Root canvas", 3));
  await writeFile(join(root, "broken.orvdoc.json"), "{");
  return root;
}

test("Canvas is registered as a read-only built-in tool", () => {
  assert.equal(CANVAS_TOOL_NAME, "Canvas");
  assert.equal(canvasToolEntry.metadata.name, "Canvas");
  assert.equal(canvasToolEntry.metadata.readOnly, true);
  assert.equal(canvasToolEntry.metadata.needsApproval, false);
  assert.equal(canvasToolEntry.metadata.riskLevel, "low");
  assert.ok(builtInTools.some((tool) => tool.metadata.name === "Canvas"));
});

test("a canvas path is project-relative and a .orvdoc.json file", () => {
  const root = "/work/project";
  assert.deepEqual(resolveCanvasPath(root, "canvases/plan.orvdoc.json"), {
    ok: true,
    absolutePath: "/work/project/canvases/plan.orvdoc.json",
    relativePath: "canvases/plan.orvdoc.json",
  });
  for (const refused of [
    "",
    "/work/project/canvases/plan.orvdoc.json",
    "file:///work/plan.orvdoc.json",
    "../plan.orvdoc.json",
    "canvases/../../plan.orvdoc.json",
    "canvases//plan.orvdoc.json",
    "./canvases/plan.orvdoc.json",
    "canvases\\plan.orvdoc.json",
    "canvases/plan.html",
    "canvases/plan.orvdoc.jsonx",
  ]) {
    assert.equal(resolveCanvasPath(root, refused).ok, false, refused);
  }
});

test("open names an existing canvas and reports missing or refused paths", async () => {
  const root = await workspace();
  try {
    const opened = (await canvasToolEntry.handler(
      { action: "open", path: "canvases/plan.orvdoc.json" },
      { workspaceRoot: root } as never,
    )) as { status: string; canvases: Array<{ path: string; title: string; tabs: number }> };
    assert.equal(opened.status, "opened");
    assert.deepEqual(opened.canvases, [{ path: "canvases/plan.orvdoc.json", title: "Plan", tabs: 2 }]);

    const missing = (await canvasToolEntry.handler(
      { action: "open", path: "canvases/absent.orvdoc.json" },
      { workspaceRoot: root } as never,
    )) as { status: string; canvases: unknown[] };
    assert.equal(missing.status, "missing");
    assert.deepEqual(missing.canvases, []);

    const broken = (await canvasToolEntry.handler(
      { action: "open", path: "broken.orvdoc.json" },
      { workspaceRoot: root } as never,
    )) as { status: string };
    assert.equal(broken.status, "missing");

    const refused = (await canvasToolEntry.handler(
      { action: "open", path: "../outside.orvdoc.json" },
      { workspaceRoot: root } as never,
    )) as { status: string; message?: string };
    assert.equal(refused.status, "refused");
    assert.match(refused.message ?? "", /cannot contain|inside the project/u);

    const noProject = (await canvasToolEntry.handler({ action: "open", path: "x.orvdoc.json" }, {} as never)) as {
      status: string;
    };
    assert.equal(noProject.status, "refused");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("list returns canvases only, newest first, capped", async () => {
  const root = await workspace();
  try {
    const listed = (await canvasToolEntry.handler({ action: "list" }, { workspaceRoot: root } as never)) as {
      status: string;
      canvases: Array<{ path: string; title: string; tabs: number }>;
    };
    assert.equal(listed.status, "listed");
    assert.deepEqual(
      [...listed.canvases].map((entry) => entry.path).sort(),
      ["canvases/notes.orvdoc.json", "canvases/plan.orvdoc.json", "root.orvdoc.json"],
    );
    assert.ok(listed.canvases.every((entry) => entry.path.endsWith(".orvdoc.json")));
    assert.equal(listed.canvases.find((entry) => entry.title === "Root canvas")?.tabs, 3);

    for (let index = 0; index < 60; index += 1) {
      await writeFile(join(root, "canvases", `bulk-${String(index).padStart(3, "0")}.orvdoc.json`), canvas(`Bulk ${index}`, 1));
    }
    const capped = (await canvasToolEntry.handler({ action: "list" }, { workspaceRoot: root } as never)) as {
      canvases: unknown[];
    };
    assert.equal(capped.canvases.length, 50);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("input validation: open needs a path and list takes none", async () => {
  await assert.rejects(async () => canvasToolEntry.handler({ action: "open" }, { workspaceRoot: "/work" } as never));
  await assert.rejects(async () =>
    canvasToolEntry.handler({ action: "list", path: "canvases/a.orvdoc.json" }, { workspaceRoot: "/work" } as never),
  );
});
