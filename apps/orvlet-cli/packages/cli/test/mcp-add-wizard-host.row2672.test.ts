// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/mcp-add-wizard-host.row2672.test.ts
// The /mcp-add wizard runs the same `orvlet mcp add` as the command line: real files, the CLI's own validation and trust rule.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { planMcpAdd } from "../../tui/src/app-mcp-add-wizard.ts";
import { runMcpConfigCommand } from "../src/mcp-config/command.ts";

const answers = (over: Record<string, string> = {}) => ({
  "How does the MCP server run?": "Command",
  "What should the server be called?": "notes",
  "What is its address or command?": "node server.js --stdio",
  "Where should it be saved?": "User",
  ...over,
});

async function run(argv: readonly string[], home: string, cwd: string) {
  const out: string[] = [];
  const sink = { write: (text: string) => (out.push(String(text)), true) } as unknown as NodeJS.WritableStream;
  const code = await runMcpConfigCommand({ argv, stdout: sink, stderr: sink, env: { HOME: home }, cwd, version: "test" });
  return { code, text: out.join("") };
}

test("the wizard's answers add a command server to the user config; a repeat is refused; a URL server and a bad scope work or refuse as the CLI does", async () => {
  const home = await mkdtemp(join(tmpdir(), "mcp-wizard-home-"));
  const cwd = join(home, "project");
  await mkdir(cwd, { recursive: true });
  try {
    const plan = planMcpAdd(answers());
    assert.ok(plan.ok);
    const first = await run(plan.argv, home, cwd);
    assert.equal(first.code, 0, first.text);
    const config = JSON.parse(await readFile(join(home, ".orvlet/cli/config.json"), "utf8"));
    assert.deepEqual(config.mcp.servers.notes, { type: "stdio", command: "node", args: ["server.js", "--stdio"] });
    const again = await run(plan.argv, home, cwd);
    assert.notEqual(again.code, 0);
    assert.match(again.text, /already exists/u);
    const web = planMcpAdd(answers({ "How does the MCP server run?": "Web address", "What should the server be called?": "remote", "What is its address or command?": "https://example.com/mcp" }));
    assert.ok(web.ok);
    assert.equal((await run(web.argv, home, cwd)).code, 0);
    const bad = planMcpAdd(answers({ "How does the MCP server run?": "Web address", "What should the server be called?": "ftp", "What is its address or command?": "ftp://example.com" }));
    assert.ok(bad.ok);
    const refused = await run(bad.argv, home, cwd);
    assert.notEqual(refused.code, 0);
    assert.match(refused.text, /http or https/u);
    const project = planMcpAdd(answers({ "What should the server be called?": "scoped", "Where should it be saved?": "Project" }));
    assert.ok(project.ok);
    const untrusted = await run(project.argv, home, cwd);
    assert.notEqual(untrusted.code, 0);
    assert.match(untrusted.text, /not trusted/u, "the project-trust rule is the CLI's");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
