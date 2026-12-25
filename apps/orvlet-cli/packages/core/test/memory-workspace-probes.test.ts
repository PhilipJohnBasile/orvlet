// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/memory-workspace-probes.test.ts
// Workspace validation before saving (specs/agent-memory.md, "Workspace validation before saving").
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { FileSystemPort } from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { parseMemoryFile } from "../src/memory/record.ts";
import { validateMemoryAgainstWorkspace } from "../src/memory/workspace-probes.ts";
import { memoryToolEntries } from "../src/tool/handlers/memory-tools.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { PermissionService } from "../src/permission/service.ts";

async function workspace(): Promise<{ root: string; memory: string; cleanup(): Promise<void> }> {
  const base = await mkdtemp(join(tmpdir(), "orvlet-memory-probes-"));
  const root = join(base, "project");
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "main.ts"), "export {};\n");
  await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { build: "tsc", test: "node --test" } }));
  await writeFile(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, target: "ES2022" } }));
  await writeFile(join(root, "app.yaml"), "port: 8080\nmode: dev\n");
  return { root, memory: join(base, "memory"), cleanup: () => rm(base, { recursive: true, force: true }) };
}

const fs = new NodeFileSystemAdapter();
const check = (root: string, text: string) => validateMemoryAgainstWorkspace({ fileSystem: fs, workspaceRoot: root, texts: [text] });

test("true claims validate", async () => {
  const w = await workspace();
  try {
    const r = await check(w.root, "Entry is `src/main.ts`. Run `pnpm build` first. `tsconfig.json` has `strict` set to `true`. `app.yaml` sets `port` to `8080`.");
    assert.equal(r.status, "validated", JSON.stringify(r.findings));
    assert.deepEqual(r.findings.map((f) => f.kind).sort(), ["config", "config", "path", "script"]);
    assert.ok(r.findings.every((f) => f.status === "validated"));
  } finally {
    await w.cleanup();
  }
});

test("false claims are contradicted with the reason", async () => {
  const w = await workspace();
  try {
    for (const [text, kind] of [
      ["The server lives in `src/server.ts`.", "path"],
      ["Deploy with `npm run ship`.", "script"],
      ["`tsconfig.json` sets `target` to `ES5`.", "config"],
      ["`app.yaml` sets `port` to `3000`.", "config"],
    ] as const) {
      const r = await check(w.root, text);
      assert.equal(r.status, "contradicted", text);
      assert.equal(r.findings.find((f) => f.status === "contradicted")?.kind, kind);
    }
  } finally {
    await w.cleanup();
  }
});

test("unverifiable claims are not judged", async () => {
  const w = await workspace();
  try {
    for (const text of [
      "The team prefers small pull requests.",
      "Docs at `https://example.com/guide.md`.",
      "Config is in `../outside/secret.json`.",
      "`src/old.ts` was removed last month.",
      "`tsconfig.json` sets `module` to `NodeNext`.",
      "Run `pnpm install` first.",
    ]) {
      const r = await check(w.root, text);
      assert.equal(r.status, "unverifiable", `${text} ${JSON.stringify(r.findings)}`);
    }
    await rm(join(w.root, "package.json"));
    assert.equal((await check(w.root, "Use `npm run build`.")).status, "unverifiable");
  } finally {
    await w.cleanup();
  }
});

test("probes never write or run code and stop at the deadline", async () => {
  const w = await workspace();
  try {
    const calls: string[] = [];
    const spy = new Proxy(fs, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          calls.push(String(key));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as FileSystemPort;
    await validateMemoryAgainstWorkspace({ fileSystem: spy, workspaceRoot: w.root, texts: ["`src/main.ts` and `pnpm build`"] });
    assert.ok(calls.length > 0 && calls.every((c) => c === "stat" || c === "readTextFile"), calls.join());
    const slow = { ...fs, stat: (_r: unknown, o?: { signal?: AbortSignal }) => new Promise((_, reject) => o?.signal?.addEventListener("abort", () => reject(new Error("aborted")))) } as unknown as FileSystemPort;
    const started = Date.now();
    const r = await validateMemoryAgainstWorkspace({ fileSystem: slow, workspaceRoot: w.root, texts: ["`src/main.ts`"], timeoutMs: 50 });
    assert.equal(r.status, "unverifiable");
    assert.ok(Date.now() - started < 1500);
  } finally {
    await w.cleanup();
  }
});

test("MemoryRetain refuses contradicted memories and records the status of saved ones", async () => {
  const w = await workspace();
  try {
    const registry = createToolRegistry();
    for (const entry of memoryToolEntries) registry.register(entry);
    const executor = new ToolExecutorImpl({
      registry,
      permissionService: new PermissionService(),
      permissionBroker: { requestPermission: async () => ({ decision: "allow" }) },
      emitEvent: async () => {},
      sessionId: "session",
      sessionStore: { getSession: async () => ({ projectID: "p" }), getProjectPermission: async () => null, saveProjectPermission: async () => null } as never,
      fileSystemPort: fs,
      getMemoryRoot: () => w.memory,
      workingDirectory: w.root,
      workspaceRoot: w.root,
      mode: "build",
    } as never);
    let n = 0;
    const retain = async (name: string, content: string) => {
      n += 1;
      const r = await executor.execute({ id: `c${n}`, name: "MemoryRetain", input: { name, description: `Note ${name}`, content, type: "project" } });
      return r.output as { status: string; text: string };
    };
    const bad = await retain("bad", "Tests run via `npm run verify` against `src/ghost.ts`.");
    assert.equal(bad.status, "failed");
    assert.match(bad.text, /contradicts the workspace/u);
    assert.match(bad.text, /verify.*not a package\.json script/u);
    assert.match(bad.text, /src\/ghost\.ts.*does not exist/u);
    assert.deepEqual(await readdir(w.memory).catch(() => []), []);
    assert.equal((await retain("good", "Entry point is `src/main.ts`.")).status, "success");
    assert.equal((await retain("plain", "The user likes terse answers.")).status, "success");
    assert.equal(parseMemoryFile("good", await readFile(join(w.memory, "good.md"), "utf8"), 0).validation, "validated");
    assert.equal(parseMemoryFile("plain", await readFile(join(w.memory, "plain.md"), "utf8"), 0).validation, "unverifiable");
  } finally {
    await w.cleanup();
  }
});

test("'is used to' is not a historical marker, 'used to' alone is (found by the real-model run, row 1993)", async () => {
  const w = await workspace();
  try {
    const present = await check(w.root, "The command `pnpm run deploy-prod` is used to deploy the project to production.");
    assert.equal(present.status, "contradicted", JSON.stringify(present.findings));
    const past = await check(w.root, "We used to deploy with `pnpm run deploy-prod`.");
    assert.notEqual(past.status, "contradicted", "a historical sentence is never contradicted");
  } finally {
    await w.cleanup();
  }
});
