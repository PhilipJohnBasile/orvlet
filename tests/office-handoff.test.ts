// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/office-handoff.test.ts
// specs/office-document-bridge.md: which Office app opens which file, installed-app detection, the
// checks before `open -a`, and when the row offers the button. `open` is replaced by a recorder.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
import { officeAppForPath } from "../packages/shared/src/office-apps.ts";
import { listInstalledOfficeApps, openInOfficeApp } from "../packages/desktop/src/main/desktopOfficeHandoff.ts";
import { officeHandoffTarget } from "../packages/ui/src/documents/OpenInOfficeButton.tsx";

test("file types map to Word, Excel and PowerPoint", () => {
  assert.equal(officeAppForPath("/a/Report.DOCX")?.id, "word");
  assert.equal(officeAppForPath("/a/b.csv")?.id, "excel");
  assert.equal(officeAppForPath("/a/deck.pptx")?.id, "powerpoint");
  assert.equal(officeAppForPath("/a/notes.md"), null);
  assert.equal(officeAppForPath("/a/.docx"), null);
});

test("installed apps are the bundles that exist", async () => {
  const present = new Set(["/Applications/Microsoft Excel.app"]);
  assert.deepEqual(await listInstalledOfficeApps({ exists: async (path) => present.has(path) }), ["excel"]);
});

test("open -a runs only after every check passes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-office-"));
  const doc = join(dir, "brief.docx");
  await writeFile(doc, "PK");
  const calls: Array<[string, string[]]> = [];
  const deps = {
    exists: async (path: string) => path === "/Applications/Microsoft Word.app",
    run: async (file: string, args: string[]) => {
      calls.push([file, args]);
    },
  };
  assert.deepEqual(await openInOfficeApp({ path: doc, appId: "word" }, deps), { ok: true });
  assert.deepEqual(calls, [["/usr/bin/open", ["-a", "/Applications/Microsoft Word.app", doc]]]);

  const refusals = [
    await openInOfficeApp({ path: "brief.docx", appId: "word" }, deps),
    await openInOfficeApp({ path: doc, appId: "outlook" }, deps),
    await openInOfficeApp({ path: doc, appId: "excel" }, deps),
    await openInOfficeApp({ path: join(dir, "deck.pptx"), appId: "powerpoint" }, deps),
    await openInOfficeApp({ path: join(dir, "gone.docx"), appId: "word" }, deps),
    await openInOfficeApp({ path: dir + ".docx", appId: "word" }, deps),
  ];
  assert.deepEqual(
    refusals.map((result) => (result.ok ? "ok" : result.problem)),
    [
      "The document path is not a local absolute path.",
      "Unknown Office app.",
      "Microsoft Excel does not open this kind of file.",
      "Microsoft PowerPoint is not installed in /Applications.",
      "The document no longer exists on this Mac.",
      "The document no longer exists on this Mac.",
    ],
  );
  assert.equal(calls.length, 1);

  const failing = await openInOfficeApp(
    { path: doc, appId: "word" },
    { ...deps, run: async () => Promise.reject(new Error("exit 1")) },
  );
  assert.deepEqual(failing, { ok: false, problem: "Microsoft Word could not open the document: exit 1" });
  await rm(dir, { recursive: true, force: true });
});

test("the row offers the button only for the task's local workspace, a matching type and an installed app", () => {
  assert.deepEqual(officeHandoffTarget({ path: "/p/a.xlsx", localWorkspace: true, installed: ["excel"] }), {
    appId: "excel",
    label: "Open in Excel",
  });
  assert.equal(officeHandoffTarget({ path: "/p/a.xlsx", localWorkspace: true, installed: ["word"] }), null);
  assert.equal(officeHandoffTarget({ path: "/p/a.pdf", localWorkspace: true, installed: ["word"] }), null);
  assert.equal(officeHandoffTarget({ path: "/p/a.docx", localWorkspace: false, installed: ["word"] }), null);
  assert.equal(officeHandoffTarget({ path: null, localWorkspace: true, installed: ["word"] }), null);
  // The conversation row passes the task's own identity and remote session; nested or unknown rows
  // pass nothing, which is not local.
  const rowView = readFileSync(join(repoRoot, "packages/ui/src/v4/ConversationRowView.tsx"), "utf8");
  assert.match(rowView, /workspaceIsLocal=\{!context\.workspaceIdentity\?\.trim\(\) && !context\.workspaceRemoteSessionId\?\.trim\(\)\}/u);
  const blocks = readFileSync(join(repoRoot, "packages/ui/src/ToolCallBlocks.tsx"), "utf8");
  assert.match(blocks, /workspaceIsLocal = false,/u);
});
