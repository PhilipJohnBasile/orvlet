// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/open-in-editor.test.ts
// Open in editor (specs/external-editor.md, "Open in editor"): which apps are detected, the exact
// commands run for each editor family (with a line and column from a file link), the VS Code Remote
// SSH URI, the refusals, and a message file link carrying its position into the open request.
import "../packages/ui/test/domGlobals.ts";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import {
  buildEditorPathArgs,
  buildVSCodeSshUri,
  MAC_EDITOR_DEFS,
  planEditorOpen,
  resolveEditorDefAppPath,
} from "../packages/desktop/src/main/editorOpenPlan.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg|mp3|css)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

test("detection finds the first existing bundle of each editor", () => {
  const installed = new Set(["/Applications/Cursor.app", "/Applications/Zed.app", "/System/Library/CoreServices/Finder.app"]);
  const found = MAC_EDITOR_DEFS.filter((def) => resolveEditorDefAppPath(def, (path) => installed.has(path)) !== null).map((def) => def.id);
  assert.deepEqual(found, ["cursor", "zed", "finder"]);
  const withCandidates = { id: "x", name: "X", appPath: "/Applications/X.app", appPathCandidates: ["/Users/me/Applications/X.app"], command: null };
  assert.equal(resolveEditorDefAppPath(withCandidates, (path) => path === "/Users/me/Applications/X.app"), "/Users/me/Applications/X.app");
  assert.equal(resolveEditorDefAppPath(withCandidates, () => false), null);
});

test("each editor family opens a file at its line and column", () => {
  const file = "/work/app/src/main.ts";
  assert.deepEqual(buildEditorPathArgs("vscode", file, 12, 4), ["--goto", `${file}:12:4`]);
  assert.deepEqual(buildEditorPathArgs("cursor", file, 12), ["--goto", `${file}:12`]);
  assert.deepEqual(buildEditorPathArgs("zed", file, 7, 2), [`${file}:7:2`]);
  assert.deepEqual(buildEditorPathArgs("sublime", file, 7), [`${file}:7`]);
  assert.deepEqual(buildEditorPathArgs("webstorm", file, 30, 5), ["--line", "30", "--column", "5", file]);
  assert.deepEqual(buildEditorPathArgs("idea", file, 30), ["--line", "30", file]);
  assert.deepEqual(buildEditorPathArgs("trae", file, 30), [file], "no known position syntax");
  assert.deepEqual(buildEditorPathArgs("vscode", file), [file]);

  const plan = planEditorOpen({ platform: "darwin", editorId: "vscode", path: file, pathKind: "file", options: { line: 12, column: 4 }, exists: () => true });
  assert.deepEqual(plan, {
    ok: true,
    steps: [
      { kind: "exec", file: "code", args: ["--goto", `${file}:12:4`] },
      { kind: "exec", file: "open", args: ["-a", "/Applications/Visual Studio Code.app", file] },
    ],
  });
  // A folder, or a bad position, opens without a position.
  const folder = planEditorOpen({ platform: "darwin", editorId: "vscode", path: "/work/app", pathKind: "directory", options: { line: 3 }, exists: () => true });
  assert.deepEqual(folder.ok && folder.steps[0], { kind: "exec", file: "code", args: ["/work/app"] });
  const invalid = planEditorOpen({ platform: "darwin", editorId: "zed", path: file, pathKind: "file", options: { line: -1, column: 2 }, exists: () => true });
  assert.deepEqual(invalid.ok && invalid.steps[0], { kind: "exec", file: "zed", args: [file] });
  // An app without a command-line tool opens through `open -a`.
  const trae = planEditorOpen({ platform: "darwin", editorId: "trae", path: file, pathKind: "file", exists: () => true });
  assert.deepEqual(trae.ok && trae.steps, [{ kind: "exec", file: "open", args: ["-a", "/Applications/Trae.app", file] }]);
});

test("Finder reveals files and opens folders; unknown editors and unsafe paths are refused", () => {
  assert.deepEqual(planEditorOpen({ platform: "darwin", editorId: "finder", path: "/work/a.txt", pathKind: "file" }), {
    ok: true,
    steps: [{ kind: "showItemInFolder", path: "/work/a.txt" }],
  });
  assert.deepEqual(planEditorOpen({ platform: "darwin", editorId: "finder", path: "/work", pathKind: "directory" }), {
    ok: true,
    steps: [{ kind: "openPath", path: "/work" }],
  });
  assert.deepEqual(planEditorOpen({ platform: "darwin", editorId: "notepad", path: "/work", pathKind: "directory" }), { ok: false, error: "unknown editor: notepad" });
  const option = planEditorOpen({ platform: "darwin", editorId: "vscode", path: "--install-extension=evil", pathKind: "unknown" });
  assert.equal(option.ok, false, "a relative path could be read as an option");
  assert.equal(planEditorOpen({ platform: "darwin", editorId: "vscode", path: "C:/x", pathKind: "unknown", options: { remoteTarget: { kind: "wsl", distro: "Ubuntu" } as never } }).ok, false);
});

test("a remote SSH path opens in VS Code by URI and is refused elsewhere", () => {
  const target = { kind: "ssh" as const, host: "build.example.test", username: "dev", port: 2222 };
  assert.equal(buildVSCodeSshUri("/home/dev/my app", target), "vscode-remote://ssh-remote+dev%40build.example.test%3A2222/home/dev/my%20app");
  assert.equal(buildVSCodeSshUri("/srv", { ...target, sshConfigAlias: "buildbox" }), "vscode-remote://ssh-remote+buildbox/srv");
  assert.equal(buildVSCodeSshUri("srv", { ...target, port: 22 }), "vscode-remote://ssh-remote+dev%40build.example.test/srv");
  const plan = planEditorOpen({
    platform: "darwin",
    editorId: "vscode",
    path: "/home/dev/app/main.go",
    pathKind: "unknown",
    options: { remoteTarget: target, pathKind: "file", line: 9 } as never,
    exists: () => true,
  });
  assert.deepEqual(plan.ok && plan.steps[0], {
    kind: "exec",
    file: "code",
    args: ["--file-uri", "vscode-remote://ssh-remote+dev%40build.example.test%3A2222/home/dev/app/main.go"],
  });
  const zed = planEditorOpen({ platform: "darwin", editorId: "zed", path: "/home/dev/app", pathKind: "unknown", options: { remoteTarget: target } as never });
  assert.deepEqual(zed, { ok: false, error: "Zed cannot open a remote workspace path" });
});

test("a message file link with a position opens the editor at that line and column", async () => {
  const { buildMessageFileLinkTarget, openMessageFileLinkInEditor } = await import("../packages/ui/src/components/ai-elements/message.tsx");
  const { resolveMarkdownFileLink } = await import("../packages/ui/src/lib/markdownFileLink.ts");
  const calls: Array<{ editorId: string; path: string; options: Record<string, unknown> }> = [];
  const open = async (href: string, type: "file" | "directory") => {
    const parsed = resolveMarkdownFileLink("/work/app", href)!;
    const target = buildMessageFileLinkTarget({ href, label: href, path: parsed.path, line: parsed.lineNumber, column: parsed.columnNumber, workspacePath: "/work/app" });
    await openMessageFileLinkInEditor({
      editorId: "vscode",
      fileLink: target,
      openInEditor: async (editorId, path, options) => {
        calls.push({ editorId, path, options: options as Record<string, unknown> });
        return { success: true };
      },
      statFile: async () => ({ type }),
    });
  };
  await open("./src/main.ts:42:7", "file");
  await open("src/util.ts#L10", "file");
  await open("./src/", "directory");
  assert.deepEqual(calls, [
    { editorId: "vscode", path: "/work/app/src/main.ts", options: { pathKind: "file", remoteTarget: undefined, workspaceIdentity: undefined, line: 42, column: 7 } },
    { editorId: "vscode", path: "/work/app/src/util.ts", options: { pathKind: "file", remoteTarget: undefined, workspaceIdentity: undefined, line: 10 } },
    { editorId: "vscode", path: "/work/app/src", options: { pathKind: "directory", remoteTarget: undefined, workspaceIdentity: undefined } },
  ]);
});
