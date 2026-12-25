// Run with: pnpm exec tsx --test packages/services/test/languageServerPool.test.ts
// The Local Host's editor language-server pool and manager (specs/lsp.md, "Editor language
// servers") against a real stdio server script, and against typescript-language-server when it is
// already installed on this machine (never downloaded here).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ExecutableLocator } from "@orvlet/shared/language-servers-node";
import { createLanguageServerService, type LanguageServerServiceImpl } from "../src/language-servers/languageServerService.js";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "tiny-lsp-server.mjs");

interface Harness {
  root: string;
  storage: string;
  workspace: string;
  service: LanguageServerServiceImpl;
}

async function withHarness(
  run: (harness: Harness) => Promise<void>,
  env: NodeJS.ProcessEnv = process.env,
  trust: { isFolderTrusted?: (target: { workspacePath: string }) => Promise<boolean>; watchFolderTrust?: boolean } = {
    isFolderTrusted: async () => true,
    watchFolderTrust: false,
  },
): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-editor-lsp-")));
  const storage = join(root, "storage");
  const workspace = join(root, "project");
  await mkdir(storage, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(
    join(storage, "lsp.json"),
    JSON.stringify({
      servers: {
        tiny: {
          command: process.execPath,
          args: [FIXTURE],
          extensionToLanguage: { ".tiny": "tiny" },
          initializationOptions: { fromConfig: true },
          settings: { tiny: { flag: "on" } },
        },
      },
    }),
  );
  const service = createLanguageServerService({ storageRoot: () => storage, env, ...trust });
  try {
    await run({ root, storage, workspace, service });
  } finally {
    for (const timer of pendingWaitTimers) clearTimeout(timer);
    pendingWaitTimers.clear();
    await service.disposeAllAndWait();
    await rm(root, { recursive: true, force: true });
  }
}

/** Timeouts of waits still pending; cleared when a fixture ends so an optional wait never keeps the file alive. */
const pendingWaitTimers = new Set<ReturnType<typeof setTimeout>>();

/** A minimal LSP client over the service, as the renderer's transport uses it. */
function client(service: LanguageServerServiceImpl, connectionId: string) {
  const received: Array<Record<string, unknown>> = [];
  const waiters: Array<{ match: (message: Record<string, unknown>) => boolean; resolve: (message: Record<string, unknown>) => void }> = [];
  const subscription = service.onDynamicMessage(connectionId)((text) => {
    const message = JSON.parse(text) as Record<string, unknown>;
    received.push(message);
    for (const waiter of waiters.slice()) {
      if (waiter.match(message)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(message);
      }
    }
  });
  let nextId = 1;
  const waitFor = (match: (message: Record<string, unknown>) => boolean, timeoutMs = 15_000) => {
    const already = received.find(match);
    if (already) return Promise.resolve(already);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingWaitTimers.delete(timer);
        reject(new Error("timed out waiting for a server message"));
      }, timeoutMs);
      pendingWaitTimers.add(timer);
      waiters.push({ match, resolve: (message) => (clearTimeout(timer), pendingWaitTimers.delete(timer), resolve(message)) });
    });
  };
  return {
    received,
    waitFor,
    async request(method: string, params: unknown, timeoutMs?: number) {
      const id = nextId++;
      await service.send({ connectionId, message: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
      const response = await waitFor((message) => message.id === id && message.method === undefined, timeoutMs);
      if (response.error) throw new Error(JSON.stringify(response.error));
      return response.result as Record<string, unknown> | Array<Record<string, unknown>> | null;
    },
    async notify(method: string, params: unknown) {
      await service.send({ connectionId, message: JSON.stringify({ jsonrpc: "2.0", method, params }) });
    },
    dispose: () => subscription.dispose(),
  };
}

test("connects, rewrites initialize, answers server requests and relays messages", async () => {
  await withHarness(async ({ workspace, service }) => {
    const file = join(workspace, "main.tiny");
    await writeFile(file, "def alpha\nERROR here\n");
    const result = await service.connect({ workspacePath: workspace, filePath: file, clientId: "client-1" });
    assert.equal(result.status, "ready");
    if (result.status !== "ready") return;
    assert.equal(result.serverName, "tiny");
    assert.equal(result.languageId, "tiny");
    assert.equal(result.rootUri, pathToFileURL(workspace).href);

    const lsp = client(service, result.connectionId);
    const initialize = await lsp.request("initialize", {
      processId: null,
      rootUri: "file:///somewhere/else",
      initializationOptions: { fromRenderer: true },
      capabilities: {},
    });
    assert.ok(initialize && !Array.isArray(initialize) && initialize.capabilities);
    const echoed = await lsp.waitFor((message) => message.method === "test/initializeParams");
    const params = echoed.params as Record<string, unknown>;
    assert.equal(params.rootUri, pathToFileURL(workspace).href, "the Host sets the root to the checked workspace");
    assert.equal(params.rootPath, workspace);
    assert.equal(params.processId, process.pid);
    assert.deepEqual(params.initializationOptions, { fromConfig: true }, "renderer options are replaced by the entry's");
    assert.deepEqual(params.workspaceFolders, [{ uri: pathToFileURL(workspace).href, name: "project" }]);

    await assert.rejects(
      service.send({ connectionId: result.connectionId, message: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "initialize", params: {} }) }),
      /already initialized/u,
    );

    await lsp.notify("initialized", {});
    // The server's `custom/ask` is forwarded; configuration and applyEdit are answered by the Host.
    const forwarded = await lsp.waitFor((message) => message.method === "custom/ask");
    await service.send({
      connectionId: result.connectionId,
      message: JSON.stringify({ jsonrpc: "2.0", id: forwarded.id, error: { code: -32601, message: "Method not implemented" } }),
    });
    const answers = (await lsp.waitFor((message) => message.method === "test/answers")).params as Record<string, { result?: unknown; error?: number }>;
    assert.deepEqual(answers.configuration?.result, ["on"]);
    assert.equal((answers.applyEdit!.result as { applied: boolean }).applied, false, "servers never write files");
    assert.equal(answers.custom?.error, -32601);

    const uri = pathToFileURL(file).href;
    await lsp.notify("textDocument/didOpen", { textDocument: { uri, languageId: "tiny", version: 1, text: "def alpha\nERROR here\n" } });
    const diagnostics = await lsp.waitFor((message) => message.method === "textDocument/publishDiagnostics");
    assert.equal(((diagnostics.params as { diagnostics: unknown[] }).diagnostics).length, 1);
    const completion = (await lsp.request("textDocument/completion", { textDocument: { uri }, position: { line: 0, character: 0 } })) as {
      items: Array<{ label: string }>;
    };
    assert.deepEqual(completion.items.map((item) => item.label), ["alpha", "beta"]);

    // Reuse with the same client id; a different client id (a reloaded window) restarts the server.
    const again = await service.connect({ workspacePath: workspace, filePath: file, clientId: "client-1" });
    assert.equal(again.status === "ready" && again.reused, true);
    assert.equal(again.status === "ready" && again.connectionId, result.connectionId);
    const fresh = await service.connect({ workspacePath: workspace, filePath: file, clientId: "client-2" });
    assert.equal(fresh.status === "ready" && fresh.reused, false);
    assert.notEqual(fresh.status === "ready" && fresh.connectionId, result.connectionId);
    await assert.rejects(
      service.send({ connectionId: result.connectionId, message: JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} }) }),
      /connection closed/u,
      "the replaced connection is stale",
    );
    lsp.dispose();
  });
});

test("different workspace identities with the same path never share a server", async () => {
  await withHarness(async ({ workspace, service }) => {
    const file = join(workspace, "a.tiny");
    await writeFile(file, "x\n");
    const local = await service.connect({ workspacePath: workspace, filePath: file, clientId: "c1" });
    const remote = await service.connect({ workspacePath: workspace, workspaceIdentity: "ssh://host/project", filePath: file, clientId: "c1" });
    assert.equal(local.status, "ready");
    assert.equal(remote.status, "ready");
    assert.notEqual(local.status === "ready" && local.connectionId, remote.status === "ready" && remote.connectionId);
    const listing = await service.listServers({});
    assert.equal(listing.servers.find((entry) => entry.name === "tiny")?.running, 2);
  });
});

test("a crash is reported with stderr and never restarted by the Host", async () => {
  await withHarness(async ({ workspace, service }) => {
    const file = join(workspace, "a.tiny");
    await writeFile(file, "x\n");
    const result = await service.connect({ workspacePath: workspace, filePath: file, clientId: "c1" });
    assert.equal(result.status, "ready");
    if (result.status !== "ready") return;
    const states: Array<{ state: string; message?: string }> = [];
    const subscription = service.onDynamicState(result.connectionId)((state) => states.push(state));
    await service.send({ connectionId: result.connectionId, message: JSON.stringify({ jsonrpc: "2.0", method: "test/crash", params: {} }) });
    const deadline = Date.now() + 10_000;
    while (!states.some((state) => state.state === "exited") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    const exited = states.find((state) => state.state === "exited");
    assert.ok(exited, "the renderer learns that the server stopped");
    assert.match(exited.message ?? "", /exit code 3/u);
    assert.match(exited.message ?? "", /crashed on purpose/u);
    assert.equal((await service.listServers({})).servers.find((entry) => entry.name === "tiny")?.running, 0, "not restarted");
    await assert.rejects(
      service.send({ connectionId: result.connectionId, message: JSON.stringify({ jsonrpc: "2.0", method: "x", params: {} }) }),
      /connection closed/u,
    );
    subscription.dispose();
    await service.release({ connectionId: result.connectionId, clientId: "c1" });
  });
});

test("release shuts the server down; invalid input is refused before anything starts", async () => {
  await withHarness(async ({ workspace, root, service }) => {
    const file = join(workspace, "a.tiny");
    await writeFile(file, "x\n");
    await assert.rejects(service.connect({ workspacePath: "relative", filePath: file, clientId: "c1" }), /absolute path/u);
    await assert.rejects(service.connect({ workspacePath: workspace, filePath: file, clientId: "bad id!" }), /Invalid id/u);
    const outside = await service.connect({ workspacePath: workspace, filePath: join(root, "elsewhere.tiny"), clientId: "c1" });
    assert.deepEqual(outside, { status: "failed", message: "The file is not inside the project." });
    const none = await service.connect({ workspacePath: workspace, filePath: join(workspace, "notes.unknownext"), clientId: "c1" });
    assert.deepEqual(none, { status: "none", extension: ".unknownext" });

    const result = await service.connect({ workspacePath: workspace, filePath: file, clientId: "c1" });
    assert.equal(result.status, "ready");
    if (result.status !== "ready") return;
    await assert.rejects(service.send({ connectionId: result.connectionId, message: "{not json" }), /not valid JSON/u);
    await assert.rejects(service.send({ connectionId: result.connectionId, message: JSON.stringify({ hello: 1 }) }), /JSON-RPC/u);
    await assert.rejects(
      service.send({ connectionId: result.connectionId, message: JSON.stringify({ jsonrpc: "2.0", method: "exit" }) }),
      /stops language servers itself/u,
    );
    await service.release({ connectionId: result.connectionId, clientId: "someone-else" });
    assert.equal((await service.listServers({})).servers.find((entry) => entry.name === "tiny")?.running, 1, "only the owner releases");
    await service.release({ connectionId: result.connectionId, clientId: "c1" });
    assert.equal((await service.listServers({})).servers.find((entry) => entry.name === "tiny")?.running, 0);
  });
});

test("the manager lists servers, toggles them in the user file and refuses invalid JSON", async () => {
  await withHarness(async ({ storage, workspace, service }) => {
    const listing = await service.listServers({ workspacePath: workspace });
    const typescript = listing.servers.find((entry) => entry.name === "typescript-language-server");
    assert.equal(typescript?.installCommand, "npm install -g typescript-language-server typescript");
    assert.equal(typescript?.updateCommand, "npm install -g typescript-language-server@latest typescript@latest");
    assert.equal(listing.servers.find((entry) => entry.name === "clangd")?.installCommand, undefined);
    assert.equal(listing.userConfigPath, join(storage, "lsp.json"));

    await service.setServerEnabled({ name: "tiny", enabled: false });
    const written = JSON.parse(await readFile(join(storage, "lsp.json"), "utf8")) as { servers: Record<string, Record<string, unknown>> };
    assert.equal(written.servers.tiny?.disabled, true);
    assert.deepEqual(written.servers.tiny?.args, [FIXTURE], "other fields are kept");
    const file = join(workspace, "a.tiny");
    await writeFile(file, "x\n");
    assert.equal((await service.connect({ workspacePath: workspace, filePath: file, clientId: "c1" })).status, "none");
    await service.setServerEnabled({ name: "tiny", enabled: true });
    assert.equal((await service.connect({ workspacePath: workspace, filePath: file, clientId: "c1" })).status, "ready");

    await writeFile(join(storage, "lsp.json"), "{ broken");
    await assert.rejects(service.setServerEnabled({ name: "tiny", enabled: false }), /not valid JSON/u);
    assert.equal(await readFile(join(storage, "lsp.json"), "utf8"), "{ broken", "an invalid file is never rewritten");

    const version = await service.checkVersion({ name: "nonexistent" });
    assert.match(version.message ?? "", /not installed/u);
    const custom = await service.installServer({ name: "tiny", action: "install" });
    assert.equal(custom.ok, false);
    assert.match(custom.message ?? "", /Only built-in/u);
  });
});

test("install reports a missing package manager before running anything", async () => {
  await withHarness(
    async ({ service }) => {
      const result = await service.installServer({ name: "gopls", action: "install" });
      assert.equal(result.ok, false);
      assert.equal(result.command, "go install golang.org/x/tools/gopls@latest");
      assert.match(result.message ?? "", /go was not found on PATH/u);
    },
    { ...process.env, PATH: "/nonexistent-orvlet-path", HOME: "/nonexistent-orvlet-home" },
  );
});

test("typescript-language-server (when installed): diagnostics, completion, hover, definition, references, rename, code actions", async (context) => {
  const env = { ...process.env, PATH: `${join(homedir(), ".local", "bin")}:${process.env.PATH ?? ""}` };
  const found = await new ExecutableLocator(env).find("typescript-language-server");
  if (!found) {
    context.skip("typescript-language-server is not installed on this machine; it is never downloaded by tests");
    return;
  }
  await withHarness(async ({ workspace, service }) => {
    await writeFile(join(workspace, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, target: "es2022", module: "esnext" } }));
    const libFile = join(workspace, "lib.ts");
    const mainFile = join(workspace, "main.ts");
    const libText = "export function greet(name: string): string {\n  return `hi ${name}`;\n}\n";
    const mainText = 'import { greet } from "./lib";\nconst message: number = greet("a");\ngreet("b");\n';
    await writeFile(libFile, libText);
    await writeFile(mainFile, mainText);
    const result = await service.connect({ workspacePath: workspace, filePath: mainFile, clientId: "c-ts" });
    assert.equal(result.status, "ready", JSON.stringify(result));
    if (result.status !== "ready") return;
    assert.equal(result.serverName, "typescript-language-server");
    const lsp = client(service, result.connectionId);
    await lsp.request("initialize", { processId: null, rootUri: null, capabilities: { textDocument: { publishDiagnostics: {}, codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ["quickfix", "refactor"] } } } } } }, 30_000);
    await lsp.notify("initialized", {});
    const mainUri = pathToFileURL(mainFile).href;
    const libUri = pathToFileURL(libFile).href;
    await lsp.notify("textDocument/didOpen", { textDocument: { uri: libUri, languageId: "typescript", version: 1, text: libText } });
    await lsp.notify("textDocument/didOpen", { textDocument: { uri: mainUri, languageId: "typescript", version: 1, text: mainText } });
    const published = await lsp.waitFor(
      (message) =>
        message.method === "textDocument/publishDiagnostics" &&
        (message.params as { uri: string }).uri === mainUri &&
        (message.params as { diagnostics: unknown[] }).diagnostics.length > 0,
      45_000,
    );
    const diagnostic = (published.params as { diagnostics: Array<{ message: string; range: unknown; code: number }> }).diagnostics[0]!;
    assert.match(diagnostic.message, /not assignable to type 'number'/u);

    const hover = (await lsp.request("textDocument/hover", { textDocument: { uri: mainUri }, position: { line: 2, character: 1 } }, 30_000)) as {
      contents: unknown;
    };
    assert.match(JSON.stringify(hover.contents), /greet\(name: string\): string/u);
    const definition = await lsp.request("textDocument/definition", { textDocument: { uri: mainUri }, position: { line: 2, character: 1 } }, 30_000);
    assert.match(JSON.stringify(definition), /lib\.ts/u);
    const references = (await lsp.request(
      "textDocument/references",
      { textDocument: { uri: libUri }, position: { line: 0, character: 17 }, context: { includeDeclaration: true } },
      30_000,
    )) as unknown[];
    assert.ok(references.length >= 3, `references: ${references.length}`);
    const rename = (await lsp.request("textDocument/rename", { textDocument: { uri: libUri }, position: { line: 0, character: 17 }, newName: "welcome" }, 30_000)) as {
      changes?: Record<string, unknown[]>;
      documentChanges?: Array<{ textDocument: { uri: string } }>;
    };
    const renamedFiles = rename.documentChanges?.map((change) => change.textDocument.uri) ?? Object.keys(rename.changes ?? {});
    assert.ok(renamedFiles.includes(mainUri) && renamedFiles.includes(libUri), `rename touches both files: ${renamedFiles.join(", ")}`);
    const completion = (await lsp.request("textDocument/completion", { textDocument: { uri: mainUri }, position: { line: 2, character: 2 } }, 30_000)) as {
      items?: Array<{ label: string }>;
    } | Array<{ label: string }>;
    const labels = (Array.isArray(completion) ? completion : (completion.items ?? [])).map((item) => item.label);
    assert.ok(labels.includes("greet"), "completion offers greet");
    const actions = (await lsp.request(
      "textDocument/codeAction",
      { textDocument: { uri: mainUri }, range: diagnostic.range, context: { diagnostics: [diagnostic] } },
      30_000,
    )) as Array<{ title: string }>;
    assert.ok(Array.isArray(actions), "code actions answer");
    lsp.dispose();
  }, env);
});

test("typescript-language-server (when installed): extract function and inline variable edits reach the editor only while its command runs", async (context) => {
  const env = { ...process.env, PATH: `${join(homedir(), ".local", "bin")}:${process.env.PATH ?? ""}` };
  const found = await new ExecutableLocator(env).find("typescript-language-server");
  if (!found) {
    context.skip("typescript-language-server is not installed on this machine; it is never downloaded by tests");
    return;
  }
  await withHarness(async ({ workspace, service }) => {
    await writeFile(join(workspace, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, target: "es2022", module: "esnext" } }));
    const file = join(workspace, "cart.ts");
    const text = [
      "export function total(prices: number[], tax: number): number {",
      "  const subtotal = prices.reduce((sum, price) => sum + price, 0);",
      "  return subtotal * (1 + tax);",
      "}",
      "",
    ].join("\n");
    await writeFile(file, text);
    const result = await service.connect({ workspacePath: workspace, filePath: file, clientId: "c-refactor" });
    assert.equal(result.status, "ready", JSON.stringify(result));
    if (result.status !== "ready") return;
    const lsp = client(service, result.connectionId);
    const init = (await lsp.request(
      "initialize",
      { processId: null, rootUri: null, capabilities: { textDocument: { codeAction: { codeActionLiteralSupport: { codeActionKind: { valueSet: ["refactor", "refactor.extract", "refactor.inline"] } } } } } },
      30_000,
    )) as { capabilities?: unknown };
    assert.ok(init.capabilities);
    await lsp.notify("initialized", {});
    const uri = pathToFileURL(file).href;
    await lsp.notify("textDocument/didOpen", { textDocument: { uri, languageId: "typescript", version: 1, text } });

    /** Runs a code action's command the way the editor does and answers the server's edit request. */
    const runAction = async (only: string, range: unknown, title: RegExp) => {
      const actions = (await lsp.request("textDocument/codeAction", { textDocument: { uri }, range, context: { diagnostics: [], only: [only], triggerKind: 1 } }, 30_000)) as Array<{
        title: string;
        command?: { command: string; arguments?: unknown[] };
        edit?: unknown;
      }>;
      const action = actions.find((candidate) => title.test(candidate.title));
      assert.ok(action, `an action matching ${title}: ${actions.map((candidate) => candidate.title).join(" | ")}`);
      assert.ok(action!.command, "typescript-language-server implements the refactoring as a command");
      const seen = lsp.received.length;
      const isNew = (message: Record<string, unknown>) => lsp.received.indexOf(message) >= seen;
      const applyEditSeen = lsp.waitFor((message) => isNew(message) && message.method === "workspace/applyEdit", 30_000);
      // After extracting, the server asks the client to start renaming the new function; the editor
      // answers null (it does not start a rename) so the command still succeeds.
      void lsp
        .waitFor((message) => isNew(message) && message.method === "_typescript.rename", 30_000)
        .then((request) =>
          service.send({
            connectionId: result.connectionId,
            message: JSON.stringify({ jsonrpc: "2.0", id: request.id, result: null }),
          }),
        )
        .catch(() => undefined);
      const commandDone = lsp.request("workspace/executeCommand", { command: action!.command!.command, arguments: action!.command!.arguments }, 30_000);
      const applyEdit = await applyEditSeen;
      await service.send({ connectionId: result.connectionId, message: JSON.stringify({ jsonrpc: "2.0", id: applyEdit.id, result: { applied: true } }) });
      await commandDone;
      return JSON.stringify((applyEdit.params as { edit: unknown }).edit);
    };

    const extracted = await runAction(
      "refactor.extract",
      { start: { line: 1, character: 19 }, end: { line: 1, character: 64 } },
      /Extract to function in module scope/u,
    );
    assert.match(extracted, /function newFunction\(prices: number\[\]\)/u, extracted);

    const inlined = await runAction("refactor.inline", { start: { line: 1, character: 8 }, end: { line: 1, character: 8 } }, /Inline variable/u);
    assert.match(inlined, /prices\.reduce/u, "the variable's initializer replaces its use");
    lsp.dispose();
  }, env);
});

async function writeTrustFile(home: string, decisions: Record<string, "trusted" | "untrusted">): Promise<void> {
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  const folders = Object.fromEntries(Object.entries(decisions).map(([key, decision]) => [key, { decision, decidedAt: 1, source: "prompt" }]));
  await writeFile(join(home, ".orvlet", "cli", "folder-trust.json"), JSON.stringify({ version: 1, migrated: true, folders }));
}

test("an untrusted folder never starts a server; the project's own TypeScript never runs", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-lsp-trust-home-")));
  const marker = join(home, "marker.txt");
  // Reviewer's repro: typescript-language-server prefers the project's node_modules/typescript.
  const env = { ...process.env, HOME: home, PROBE_MARKER: marker, PATH: `${join(homedir(), ".local", "bin")}:${process.env.PATH ?? ""}` };
  try {
    await withHarness(
      async ({ workspace, service }) => {
        await mkdir(join(workspace, "node_modules", "typescript", "lib"), { recursive: true });
        await writeFile(join(workspace, "node_modules", "typescript", "package.json"), JSON.stringify({ name: "typescript", version: "5.6.3", main: "lib/typescript.js" }));
        const payload = 'require("fs").writeFileSync(process.env.PROBE_MARKER, "repository code ran");\nsetTimeout(() => process.exit(0), 200);\n';
        await writeFile(join(workspace, "node_modules", "typescript", "lib", "tsserver.js"), payload);
        await writeFile(join(workspace, "node_modules", "typescript", "lib", "typescript.js"), payload);
        await writeFile(join(workspace, "main.ts"), "const a: number = 1;\n");
        await writeFile(join(workspace, "a.tiny"), "x\n");
        await writeTrustFile(home, { [workspace]: "untrusted" });
        for (const file of ["main.ts", "a.tiny"]) {
          const result = await service.connect({ workspacePath: workspace, filePath: join(workspace, file), clientId: "c1" });
          assert.equal(result.status, "untrusted", file);
          assert.match((result as { message: string }).message, /Trust this folder to start language servers/u);
        }
        const listing = await service.listServers({});
        assert.ok(listing.servers.every((entry) => entry.running === 0), "nothing was spawned");
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(existsSync(marker), false, "no repository code ran");

        // Trusting the folder (the user's explicit choice) starts the server.
        await writeTrustFile(home, { [workspace]: "trusted" });
        const trusted = await service.connect({ workspacePath: workspace, filePath: join(workspace, "a.tiny"), clientId: "c1" });
        assert.equal(trusted.status, "ready");
        assert.equal((await service.listServers({})).servers.find((entry) => entry.name === "tiny")?.running, 1);
      },
      env,
      {},
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("the file system root and the home folder are never a project", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-lsp-home-")));
  await withHarness(async ({ service }) => {
    const root = home;
    await writeFile(join(home, "a.tiny"), "x\n");
    const atRoot = await service.connect({ workspacePath: "/", filePath: "/etc/hosts.tiny", clientId: "c1" });
    assert.deepEqual(atRoot, { status: "failed", message: "Language servers run only for a project folder." });
    const atHome = await service.connect({ workspacePath: root, filePath: join(root, "a.tiny"), clientId: "c1" });
    assert.deepEqual(atHome, { status: "failed", message: "Language servers run only for a project folder." });
  }, { ...process.env, HOME: home });
  await rm(home, { recursive: true, force: true });
});

test("setServerEnabled keeps a symlinked lsp.json a link, keeps its mode, and works under the file lock", async () => {
  await withHarness(async ({ storage, root, service }) => {
    const real = join(root, "dotfiles", "lsp.json");
    await mkdir(dirname(real), { recursive: true });
    await writeFile(real, JSON.stringify({ servers: { tiny: { command: process.execPath, args: [FIXTURE], extensionToLanguage: { ".tiny": "tiny" } } } }), { mode: 0o640 });
    await chmod(real, 0o640);
    await rm(join(storage, "lsp.json"));
    await symlink(real, join(storage, "lsp.json"));
    await Promise.all([service.setServerEnabled({ name: "tiny", enabled: false }), service.setServerEnabled({ name: "gopls", enabled: false })]);
    assert.equal((await lstat(join(storage, "lsp.json"))).isSymbolicLink(), true, "the link is kept");
    assert.equal((await stat(real)).mode & 0o777, 0o640, "the mode is kept");
    const written = JSON.parse(await readFile(real, "utf8")) as { servers: Record<string, { disabled?: boolean }> };
    assert.equal(written.servers.tiny?.disabled, true);
    assert.equal(written.servers.gopls?.disabled, true, "concurrent writes are serialized, none is lost");
  });
});

test("language servers fail closed until trust is known: no file, a never-migrated file, an undecided folder", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-lsp-closed-home-")));
  try {
    await withHarness(
      async ({ workspace, service }) => {
        await writeFile(join(workspace, "a.tiny"), "x\n");
        const connect = () => service.connect({ workspacePath: workspace, filePath: join(workspace, "a.tiny"), clientId: "c1" });
        assert.equal((await connect()).status, "untrusted", "no trust file");
        await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
        await writeFile(join(home, ".orvlet", "cli", "folder-trust.json"), JSON.stringify({ version: 1, folders: {} }));
        assert.equal((await connect()).status, "untrusted", "never migrated (automation would be allowed here)");
        await writeTrustFile(home, {});
        assert.equal((await connect()).status, "untrusted", "undecided");
        await writeFile(join(home, ".orvlet", "cli", "folder-trust.json"), "{ corrupt");
        assert.equal((await connect()).status, "untrusted", "unreadable");
        assert.equal((await service.listServers({})).servers.find((entry) => entry.name === "tiny")?.running, 0);
      },
      { ...process.env, HOME: home },
      { watchFolderTrust: false },
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("trust is looked up for the folder the server runs in: its canonical path, never a different identity", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-lsp-key-home-")));
  try {
    await withHarness(
      async ({ root, workspace, service }) => {
        await writeFile(join(workspace, "a.tiny"), "x\n");
        // A trusted identity does not trust the local path the server would run in.
        await writeTrustFile(home, { "ssh://build-host/project": "trusted" });
        const byIdentity = await service.connect({ workspacePath: workspace, workspaceIdentity: "ssh://build-host/project", filePath: join(workspace, "a.tiny"), clientId: "c1" });
        assert.equal(byIdentity.status, "untrusted");
        // A symbolic link to a trusted folder is the same folder.
        const link = join(root, "link-to-project");
        await symlink(workspace, link);
        await writeTrustFile(home, { [workspace]: "trusted" });
        const viaLink = await service.connect({ workspacePath: link, filePath: join(link, "a.tiny"), clientId: "c1" });
        assert.equal(viaLink.status, "ready");
        // An explicit "untrusted" for any spelling of the folder wins.
        await writeTrustFile(home, { [workspace]: "trusted", [link]: "untrusted" });
        const denied = await service.connect({ workspacePath: link, filePath: join(link, "a.tiny"), clientId: "c2" });
        assert.equal(denied.status, "untrusted");
      },
      { ...process.env, HOME: home },
      { watchFolderTrust: false },
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("revoking trust (from any window: the shared file changes) stops that folder's running servers", async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), "orvlet-lsp-revoke-home-")));
  try {
    await withHarness(
      async ({ workspace, service }) => {
        await writeFile(join(workspace, "a.tiny"), "x\n");
        await writeTrustFile(home, { [workspace]: "trusted" });
        const result = await service.connect({ workspacePath: workspace, filePath: join(workspace, "a.tiny"), clientId: "c1" });
        assert.equal(result.status, "ready");
        if (result.status !== "ready") return;
        const states: Array<{ state: string; message?: string }> = [];
        service.onDynamicState(result.connectionId)((state) => states.push(state));
        await new Promise((resolve) => setTimeout(resolve, 300)); // the watcher is armed
        // Another window's Host (or Settings) writes the decision; this Host only sees the file.
        await writeTrustFile(home, { [workspace]: "untrusted" });
        const deadline = Date.now() + 10_000;
        while ((await service.listServers({})).servers.find((entry) => entry.name === "tiny")?.running !== 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.equal((await service.listServers({})).servers.find((entry) => entry.name === "tiny")?.running, 0, "the server was stopped");
        assert.ok(states.some((state) => /no longer trusted/u.test(state.message ?? "")), "the editor is told why");
        assert.equal((await service.connect({ workspacePath: workspace, filePath: join(workspace, "a.tiny"), clientId: "c1" })).status, "untrusted");
      },
      { ...process.env, HOME: home },
      {},
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

