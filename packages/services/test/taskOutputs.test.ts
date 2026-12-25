// specs/present-deliverables.md "Task outputs index". Run:
// pnpm exec tsx --test packages/services/test/taskOutputs.test.ts
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deriveTaskOutputs, sanitizeOutputUrl, type MessageLike } from "../src/task-outputs/deriveTaskOutputs.js";
import { createTaskOutputStore, outputFolderSlug } from "../src/task-outputs/taskOutputStore.js";

const WORK = "/work/site";

function tool(
  name: string,
  input: Record<string, unknown>,
  options: { status?: string; output?: unknown; at?: number; id?: string } = {},
) {
  return {
    type: "tool",
    callId: options.id ?? `${name}-${options.at ?? 0}`,
    tool: name,
    state: {
      status: options.status ?? "completed",
      input,
      output: options.output ?? "ok",
      completedAt: options.at ?? 1,
    },
  };
}

function transcript(...parts: ReturnType<typeof tool>[]): MessageLike[] {
  return [{ parts: [{ type: "text" }, ...parts] }];
}

const PRESENT_OUTPUT = JSON.stringify({
  status: "presented",
  count: 4,
  summary: "Done",
  deliverables: [
    { title: "Report", path: "report.html", kind: "artifact", action: "created" },
    { title: "Pull request", url: "https://github.com/o/r/pull/1", kind: "link" },
    { title: "Token link", url: "https://example.com/?api_key=sk-abcdefghijklmnopqrstuvwxyz123456", kind: "link" },
    { title: "Script", url: "javascript:alert(1)", kind: "link" },
    { title: "Coverage", kind: "report", description: "92 %" },
  ],
});

test("outputs come from present, artifact-kind writes, images and documents; failures are ignored", () => {
  const outputs = deriveTaskOutputs(
    transcript(
      tool("Write", { file_path: `${WORK}/src/app.ts` }, { at: 1 }),
      tool("Write", { file_path: `${WORK}/chart.svg` }, { at: 2 }),
      tool("Edit", { file_path: `${WORK}/notes.md` }, { at: 3, status: "error" }),
      tool("ApplyPatch", { patch_text: "*** Begin Patch\n*** Add File: docs/guide.md\n+x\n*** End Patch" }, { at: 4 }),
      tool("GenerateImage", { path: "images/cat.png", prompt: "cat" }, { at: 5 }),
      tool("CreateDocument", { file_path: `${WORK}/out/plan.docx` }, { at: 6 }),
      tool("present", { summary: "Done", deliverables: [] }, { at: 7, output: PRESENT_OUTPUT }),
      tool("Write", { file_path: `${WORK}/chart.svg` }, { at: 8 }),
    ),
    WORK,
  );
  assert.deepEqual(
    outputs.map((o) => [o.kind, o.source, o.path ?? o.url ?? o.title, o.createdAt]),
    [
      ["artifact", "write", "docs/guide.md", 4],
      ["image", "image", "images/cat.png", 5],
      ["document", "document", "out/plan.docx", 6],
      ["artifact", "present", "report.html", 7],
      ["link", "present", "https://github.com/o/r/pull/1", 7],
      ["report", "present", "Coverage", 7],
      ["artifact", "write", "chart.svg", 8],
    ],
  );
  assert.equal(outputs.find((o) => o.title === "Report")?.action, "created");
  assert.equal(outputs.some((o) => o.title === "Token link" || o.title === "Script"), false);
});

test("link URLs are kept only for http(s) without secrets or credentials", () => {
  assert.equal(sanitizeOutputUrl("https://example.com/a"), "https://example.com/a");
  assert.equal(sanitizeOutputUrl("https://user:pw@example.com/"), undefined);
  assert.equal(sanitizeOutputUrl("file:///etc/passwd"), undefined);
  assert.equal(sanitizeOutputUrl("https://x.test/?token=ghp_abcdefghijklmnopqrstuvwxyz0123456789"), undefined);
});

async function withRoot(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-task-outputs-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("the store round-trips, skips unchanged writes, recovers a corrupt file and searches across tasks", async () => {
  await withRoot(async (root) => {
    const warnings: string[] = [];
    const deleted: string[] = [];
    const store = createTaskOutputStore({
      rootDir: join(root, "store"),
      now: () => 1_000,
      onWarning: (message) => warnings.push(message),
      listDeletedTaskIds: async () => deleted,
    });
    const scope = { workspaceKey: WORK, workspacePath: WORK };
    assert.equal(
      await store.syncFromTranscript({ ...scope, taskId: "t1", title: "Build site", messages: transcript(tool("Write", { file_path: `${WORK}/index.html` })) }),
      true,
    );
    assert.equal(
      await store.syncFromTranscript({ ...scope, taskId: "t1", title: "Build site", messages: transcript(tool("Write", { file_path: `${WORK}/index.html` })) }),
      false,
      "unchanged outputs are not rewritten",
    );
    assert.equal(
      await store.syncFromTranscript({ ...scope, taskId: "t-empty", title: "Chat", messages: transcript() }),
      false,
      "a task without outputs writes no file",
    );
    await store.syncFromTranscript({
      ...scope,
      taskId: "t2",
      title: "Draw logo",
      messages: transcript(tool("GenerateImage", { path: "logo.png" }, { at: 9 })),
    });
    // Another workspace with the same task id is never merged.
    await store.syncFromTranscript({
      workspaceKey: "remote:ssh:host:/work/site",
      workspacePath: WORK,
      taskId: "t1",
      title: "Remote",
      messages: transcript(tool("Write", { file_path: `${WORK}/remote.html` })),
    });

    const record = await store.listTaskOutputs({ workspaceKey: WORK, taskId: "t1" });
    assert.equal(record?.title, "Build site");
    assert.deepEqual(record?.outputs.map((o) => o.path), ["index.html"]);

    const all = await store.searchOutputs({ workspaceKey: WORK });
    assert.deepEqual(all.map((o) => [o.taskId, o.path]), [["t2", "logo.png"], ["t1", "index.html"]]);
    assert.deepEqual((await store.searchOutputs({ workspaceKey: WORK, query: "draw" })).map((o) => o.path), ["logo.png"]);
    assert.deepEqual((await store.searchOutputs({ workspaceKey: WORK, kinds: ["artifact"] })).map((o) => o.path), ["index.html"]);
    assert.deepEqual((await store.searchOutputs({ workspaceKey: WORK, query: "index build" })).length, 1);
    assert.deepEqual((await store.searchOutputs({ workspaceKey: WORK, query: "nothing-here" })).length, 0);

    // A deleted task disappears from search and its file is removed.
    deleted.push("t2");
    assert.deepEqual((await store.searchOutputs({ workspaceKey: WORK })).map((o) => o.taskId), ["t1"]);
    assert.equal(await store.listTaskOutputs({ workspaceKey: WORK, taskId: "t2" }), null);

    // A corrupt file is set aside and rebuilt at the next sync.
    const [dir] = await readdir(join(root, "store"));
    const dirs = await readdir(join(root, "store"));
    assert.equal(dirs.length, 2);
    for (const name of dirs) {
      const files = await readdir(join(root, "store", name));
      if (files.includes("t1.json")) await writeFile(join(root, "store", name, "t1.json"), "{broken");
    }
    assert.ok(dir);
    assert.equal(await store.listTaskOutputs({ workspaceKey: WORK, taskId: "t1" }), null);
    assert.equal(warnings.length, 1);
    await store.syncFromTranscript({ ...scope, taskId: "t1", title: "Build site", messages: transcript(tool("Write", { file_path: `${WORK}/index.html` })) });
    assert.equal((await store.listTaskOutputs({ workspaceKey: WORK, taskId: "t1" }))?.outputs.length, 1);
  });
});

test("save to folder copies contained files, never overwrites and writes deliverables.md", async () => {
  await withRoot(async (root) => {
    const work = join(root, "work");
    const outside = join(root, "outside");
    const destination = join(root, "dest");
    await mkdir(join(work, "src"), { recursive: true });
    await mkdir(outside);
    await mkdir(destination);
    await writeFile(join(work, "report.html"), "<h1>Report</h1>");
    await writeFile(join(work, "src", "chart.svg"), "<svg/>");
    await writeFile(join(outside, "secret.html"), "nope");
    await symlink(join(outside, "secret.html"), join(work, "escape.html"));
    const store = createTaskOutputStore({ rootDir: join(root, "store"), now: () => Date.UTC(2026, 8, 29, 12) });
    const presentOutput = JSON.stringify({
      status: "presented",
      count: 3,
      summary: "s",
      deliverables: [
        { title: "Docs", url: "https://example.com/docs", kind: "link" },
        { title: "Old", path: "old.html", kind: "file", action: "deleted" },
      ],
    });
    await store.syncFromTranscript({
      workspaceKey: work,
      workspacePath: work,
      taskId: "task-1",
      title: "Quarterly report: Q3/Q4!",
      messages: transcript(
        tool("Write", { file_path: join(work, "report.html") }, { at: 1 }),
        tool("Write", { file_path: join(work, "src", "chart.svg") }, { at: 2 }),
        tool("Write", { file_path: join(work, "escape.html") }, { at: 3 }),
        tool("Write", { file_path: join(work, "missing.md") }, { at: 4 }),
        tool("Write", { file_path: join(outside, "secret.html") }, { at: 5 }),
        tool("present", {}, { at: 6, output: presentOutput }),
      ),
    });
    const first = await store.saveTaskOutputsToFolder({ workspaceKey: work, taskId: "task-1", workspacePath: work, destination });
    assert.match(first.folder, /Quarterly-report-Q3-Q4-2026-09-29$/);
    assert.deepEqual(first.copied.sort(), ["report.html", "src/chart.svg"]);
    assert.deepEqual(
      first.skipped.map((s) => [s.path, s.reason]).sort(),
      [
        ["escape.html", "outside the project"],
        ["missing.md", "missing"],
        [join(outside, "secret.html"), "outside the project"],
      ].sort(),
    );
    assert.equal(await readFile(join(first.folder, "src", "chart.svg"), "utf8"), "<svg/>");
    const index = await readFile(join(first.folder, "deliverables.md"), "utf8");
    assert.match(index, /# Quarterly report: Q3\/Q4!/);
    assert.match(index, /\[report\.html\]\(report\.html\)/);
    assert.match(index, /<https:\/\/example\.com\/docs>/);
    assert.match(index, /missing\.md \(not copied\)/);
    assert.match(index, /\*\*Old\*\* \(deleted\)/);

    const second = await store.saveTaskOutputsToFolder({ workspaceKey: work, taskId: "task-1", workspacePath: work, destination });
    assert.notEqual(second.folder, first.folder);
    assert.match(second.folder, /-2$/);

    await assert.rejects(
      store.saveTaskOutputsToFolder({ workspaceKey: work, taskId: "task-1", workspacePath: work, destination: join(root, "nope") }),
      /does not exist/,
    );
    await assert.rejects(
      store.saveTaskOutputsToFolder({ workspaceKey: work, taskId: "unknown", workspacePath: work, destination }),
      /no outputs/,
    );
  });
});

test("folder slugs keep letters and digits only", () => {
  assert.equal(outputFolderSlug("  Hello, World / ü "), "Hello-World-u");
  assert.equal(outputFolderSlug("***"), "task");
});
