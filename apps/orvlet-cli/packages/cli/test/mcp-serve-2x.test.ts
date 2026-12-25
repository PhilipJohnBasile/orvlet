import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { Client, InMemoryTransport, ProtocolError } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { runMcpServeCommand } from "../src/mcp-serve/command.js";
import { createOrvletMcpServer, type McpBridgeCaller } from "../src/mcp-serve/server.js";

const stubBridge: McpBridgeCaller = async (method) => {
  if (method === "capabilities") return { knowledgeSearch: false } as never;
  if (method === "workspaces.list") return { workspaces: [] } as never;
  throw new Error(`Unexpected bridge call: ${method}`);
};

test("orvlet mcp serve publishes SEP-2640 skills, emits 2026-07-28 cache hints, and enforces maxToolInputElements", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-cli-skills-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const skillRoot = join(dir, "release-check");
  await mkdir(join(skillRoot, "references"), { recursive: true });
  await writeFile(
    join(skillRoot, "SKILL.md"),
    "---\nname: release-check\ndescription: Verify release readiness.\n---\n\n# Release Check\nRun all gates.\n",
    "utf8",
  );
  await writeFile(join(skillRoot, "references", "CHECKLIST.md"), "- [x] Verified\n", "utf8");

  const skillsCatalog = await loadSkills(dir, {
    cacheHint: { ttlMs: 30_000, cacheScope: "private" },
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(
    () =>
      createOrvletMcpServer({
        bridge: stubBridge,
        version: "2.4.0-test",
        tools: ["list_workspaces"],
        skillsCatalog,
      }),
    { transport: serverTransport },
  );
  t.after(() => handle.close());

  const client = new Client(
    { name: "cli-2x-test", version: "1.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  t.after(() => client.close());
  await client.connect(clientTransport);

  assert.equal(client.getProtocolEra(), "modern");
  assert.equal(client.getNegotiatedProtocolVersion(), "2026-07-28");

  // List tools returns 2026-07-28 cache hints.
  const tools = await client.listTools();
  assert.equal(tools.tools.length, 1);
  assert.equal(tools.tools[0]?.name, "list_workspaces");

  // SkillsClient discovers and verifies skills over SEP-2640.
  const skills = new SkillsClient(client);
  assert.equal(skills.supported, true);
  assert.equal(skills.directoryRead, true);
  const listed = await skills.list();
  assert.equal(listed.skills.length, 1);
  assert.equal(listed.skills[0]?.frontmatter.name, "release-check");
  const manifest = await skills.read(listed.skills[0]!);
  assert.equal(manifest.verified, true);
  assert.match(manifest.body ?? "", /Run all gates/);
  const checklist = await skills.read(listed.skills[0]!, "references/CHECKLIST.md");
  assert.equal(checklist.verified, true);
  assert.match(checklist.text ?? "", /Verified/);

  // CVE-2026-111768: oversized tool arguments (> 10,000 elements) rejected with InvalidParams (-32602).
  const hugeArgs: Record<string, number> = {};
  for (let i = 0; i < 10_005; i += 1) hugeArgs[`k${i}`] = i;
  await assert.rejects(
    () => client.callTool({ name: "list_workspaces", arguments: hugeArgs }),
    (error: unknown) =>
      error instanceof ProtocolError &&
      error.code === -32602 &&
      /maximum of 10000 elements/u.test(error.message),
  );
});

test("runMcpServeCommand exits non-zero when --skills-dir cannot be loaded", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let errOut = "";
  let stdOut = "";
  stderr.on("data", (chunk) => { errOut += String(chunk); });
  stdout.on("data", (chunk) => { stdOut += String(chunk); });

  const code = await runMcpServeCommand({
    argv: ["serve", "--skills-dir", "/nonexistent/orvlet-missing-skills-dir-99999"],
    stdin,
    stdout,
    stderr,
    env: {},
    version: "2.4.0-test",
  });
  assert.equal(code, 1);
  assert.equal(stdOut, "");
  assert.match(errOut, /failed to load skills/u);
});
