// Run with: pnpm exec tsx --test tests/media-mcp-bundled-entry.test.ts
// specs/media-edit-mcp.md, "Built-in entry in Settings > MCP": the entry list Main returns, its schema, the draft
// Settings opens, and the bundling script's self-contained server.mjs answering tools/list with no node_modules.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { bundledMcpServerDraft, bundledMcpServerListSchema } from "../packages/shared/src/mcp-bundled-servers.ts";
import { listBundledMcpServers, MEDIA_EDIT_SERVER_ID } from "../packages/desktop/src/main/mcpBundledServers/bundledMcpServers.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const work: string[] = [];
after(async () => {
  for (const dir of work) await rm(dir, { recursive: true, force: true });
});
async function temp(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  work.push(dir);
  return dir;
}

test("the entry exists only when the bundled script is present and passes the IPC schema", async () => {
  const resources = await temp("orvlet-media-entry-");
  const none = await listBundledMcpServers({ resourcesDir: resources, execPath: "/app/Orvlet", fileExists: async () => false });
  assert.deepEqual(none, []);
  const script = join(resources, "media-mcp", "server.mjs");
  const seen: string[] = [];
  const servers = await listBundledMcpServers({
    resourcesDir: resources,
    execPath: "/Applications/Orvlet.app/Contents/MacOS/Orvlet",
    fileExists: async (path) => (seen.push(path), path === script),
  });
  assert.deepEqual(seen, [script, join(resources, "game-tools-mcp", "server.mjs")]);
  assert.equal(servers.length, 1);
  assert.doesNotThrow(() => bundledMcpServerListSchema.parse(servers));
  const [server] = servers;
  assert.equal(server!.id, MEDIA_EDIT_SERVER_ID);
  assert.equal(server!.command, "/Applications/Orvlet.app/Contents/MacOS/Orvlet");
  assert.deepEqual(server!.args, [script]);
  assert.deepEqual(server!.env, { ELECTRON_RUN_AS_NODE: "1" });
  assert.deepEqual(server!.requires, ["ffmpeg", "ffprobe"]);
  assert.throws(() => bundledMcpServerListSchema.parse([{ ...server, url: "https://example.com" }]), "unknown keys are refused");
});

test("the draft Settings opens is a stdio command with no secrets and no required inputs", async () => {
  const [server] = await listBundledMcpServers({ resourcesDir: "/r", execPath: "/app/Orvlet", fileExists: async () => true });
  const draft = bundledMcpServerDraft(server!);
  assert.equal(draft.type, "stdio");
  assert.equal(draft.name, "orvlet-media-edit");
  assert.equal(draft.url, undefined);
  assert.deepEqual([draft.requiredInputs, draft.secretInputs], [[], []]);
});

test("the bundling script yields one self-contained server.mjs that lists six tools without node_modules", async () => {
  const out = await temp("orvlet-media-bundle-");
  execFileSync(process.execPath, [join(root, "packages/desktop/scripts/build-media-mcp.mjs")], {
    cwd: root,
    env: { ...process.env, ORVLET_MEDIA_MCP_OUT: out },
    stdio: "pipe",
  });
  const bundle = await readFile(join(out, "server.mjs"), "utf8");
  assert.doesNotMatch(bundle, /from "@modelcontextprotocol/u, "the SDK is bundled in");
  // Run from a folder with no node_modules anywhere above it.
  const isolated = await temp("orvlet-media-isolated-");
  await mkdir(join(isolated, "media-mcp"));
  await copyFile(join(out, "server.mjs"), join(isolated, "media-mcp", "server.mjs"));
  await writeFile(join(isolated, "package.json"), "{}");
  const client = new Client({ name: "bundle-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(isolated, "media-mcp", "server.mjs")], cwd: isolated, env: { ...process.env, ORVLET_MEDIA_WORKSPACE: isolated } }));
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), ["media_concat", "media_extract_audio", "media_loudness_normalize", "media_resize", "media_transcode", "media_trim"]);
  } finally {
    await client.close();
  }
});
