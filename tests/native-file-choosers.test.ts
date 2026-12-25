// specs/native-file-choosers.md. Run the exact production registration functions without Electron.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const text = readFileSync(
  new URL("../packages/desktop/src/main/desktopMainIpcPlatform.ts", import.meta.url),
  "utf8",
);
const source = ts.createSourceFile("desktopMainIpcPlatform.ts", text, ts.ScriptTarget.Latest, true);
const names = new Set(["requireNativeFileChooserOwner", "registerNativeFileChooserIpcHandlers"]);
const functions = source.statements.filter(
  (node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && names.has(node.name?.text ?? ""),
);
assert.equal(functions.length, 2, "Execute the actual production functions, not copied test logic");
const executable = ts.transpileModule(functions.map((node) => node.getText(source)).join("\n"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

interface Sender { destroyed: boolean; isDestroyed(): boolean }
interface Owner { webContents: Sender; destroyed: boolean; isDestroyed(): boolean }
interface Result { canceled: boolean; filePaths: string[] }
type Handler = (event: { sender: Sender }) => Promise<string | string[] | null>;

function harness(show: (owner: Owner, properties: string[]) => Promise<Result>) {
  const owners = new Map<Sender, Owner>();
  const handlers = new Map<string, Handler>();
  const calls: { owner: Owner; properties: string[] }[] = [];
  const context = {
    exports: {},
    BrowserWindow: { fromWebContents: (sender: Sender) => owners.get(sender) ?? null },
    PlatformChannels: { SelectDirectory: "directory", SelectFile: "file", SelectFiles: "files" },
    ipcMain: { handle: (name: string, handler: Handler) => handlers.set(name, handler) },
    dialog: {
      showOpenDialog: (owner: Owner, options: { properties: string[] }) => {
        const properties = Array.from(options.properties);
        calls.push({ owner, properties });
        return show(owner, properties);
      },
    },
  };
  runInNewContext(`${executable}\nregisterNativeFileChooserIpcHandlers();`, context);
  function createOwner() {
    const sender: Sender = { destroyed: false, isDestroyed() { return this.destroyed; } };
    const owner: Owner = { webContents: sender, destroyed: false, isDestroyed() { return this.destroyed; } };
    owners.set(sender, owner);
    return { sender, owner };
  }
  return {
    owners, calls, createOwner,
    invoke: async (channel: string, sender: Sender) => {
      const result = await handlers.get(channel)!({ sender });
      // Compare array values from the isolated VM in the test's own realm.
      return Array.isArray(result) ? Array.from(result) : result;
    },
  };
}

function deferred() {
  let resolve!: (result: Result) => void;
  const promise = new Promise<Result>((done) => { resolve = done; });
  return { promise, resolve };
}

test("the existing platform registration uses the owner-aware chooser registration", () => {
  const registration = source.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === "registerPlatformIpcHandlers",
  );
  assert.ok(registration?.getText(source).includes("registerNativeFileChooserIpcHandlers();"));
});

for (const [channel, properties, expected] of [
  ["directory", ["openDirectory", "createDirectory"], "/owned/a"],
  ["file", ["openFile"], "/owned/a"],
  ["files", ["openFile", "multiSelections"], ["/owned/a", "/owned/b"]],
] as const) {
  test(`${channel} keeps its parent, properties, selection and cancellation contracts`, async () => {
    let result: Result = { canceled: false, filePaths: ["/owned/a", "/owned/b"] };
    const h = harness(async () => result);
    const { owner, sender } = h.createOwner();
    assert.deepEqual(await h.invoke(channel, sender), expected);
    assert.equal(h.calls[0].owner, owner);
    assert.deepEqual(h.calls[0].properties, properties);
    result = { canceled: true, filePaths: ["/ignored"] };
    assert.deepEqual(await h.invoke(channel, sender), channel === "files" ? [] : null);
    result = { canceled: false, filePaths: [] };
    assert.deepEqual(await h.invoke(channel, sender), channel === "files" ? [] : null);
  });
}

test("two pending windows retain their own chooser parents and out-of-order results", async () => {
  const first = deferred(), second = deferred();
  let count = 0;
  const h = harness(() => (++count === 1 ? first.promise : second.promise));
  const a = h.createOwner(), b = h.createOwner();
  const requestA = h.invoke("file", a.sender), requestB = h.invoke("file", b.sender);
  assert.equal(h.calls[0].owner, a.owner);
  assert.equal(h.calls[1].owner, b.owner);
  second.resolve({ canceled: false, filePaths: ["/b"] });
  assert.equal(await requestB, "/b");
  first.resolve({ canceled: false, filePaths: ["/a"] });
  assert.equal(await requestA, "/a");
});

test("missing, destroyed and mismatched owners refuse before opening any chooser", async () => {
  const h = harness(async () => ({ canceled: false, filePaths: ["/unreachable"] }));
  const unrelated = h.createOwner();
  const current = h.createOwner();
  h.owners.delete(current.sender);
  await assert.rejects(h.invoke("file", current.sender), /no longer available/u);
  h.owners.set(current.sender, current.owner);
  current.owner.destroyed = true;
  await assert.rejects(h.invoke("directory", current.sender), /no longer available/u);
  current.owner.destroyed = false;
  current.sender.destroyed = true;
  await assert.rejects(h.invoke("files", current.sender), /no longer available/u);
  current.sender.destroyed = false;
  h.owners.set(current.sender, unrelated.owner);
  await assert.rejects(h.invoke("file", current.sender), /no longer available/u);
  assert.equal(h.calls.length, 0, "No unrelated-window or unparented fallback");
});

for (const loss of ["sender", "window", "mapping", "replacement"] as const) {
  test(`pending selection refuses after ${loss} ownership loss`, async () => {
    const pending = deferred();
    const h = harness(() => pending.promise);
    const current = h.createOwner();
    const request = h.invoke("file", current.sender);
    if (loss === "sender") current.sender.destroyed = true;
    if (loss === "window") current.owner.destroyed = true;
    if (loss === "mapping") h.owners.delete(current.sender);
    if (loss === "replacement") {
      const replacement = h.createOwner().owner;
      replacement.webContents = current.sender;
      h.owners.set(current.sender, replacement);
    }
    pending.resolve({ canceled: false, filePaths: ["/stale"] });
    await assert.rejects(request, /no longer available|has changed/u);
    assert.equal(h.calls.length, 1, "No retry on a different owner");
  });
}

test("native dialog failure remains the original rejection without another chooser", async () => {
  const failure = new Error("Native chooser failed");
  const h = harness(async () => { throw failure; });
  const { sender } = h.createOwner();
  await assert.rejects(h.invoke("file", sender), (error) => error === failure);
  assert.equal(h.calls.length, 1);
});
