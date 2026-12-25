// Row 3100 real-agent verification: the installed OpenCode ACP agent accepts the scoped stdio MCP
// server in session/new, starts it, and the bridge closes when the agent closes.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/external-agent-mcp-bridge.opencode.row3100.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { AcpAgentConnection } from "../src/external-agent/acp-connection.ts";

const CLI_DIST = fileURLToPath(new URL("../../cli/dist/orvlet.cjs", import.meta.url));
const OPENCODE = ["/opt/homebrew/bin/opencode", "/usr/local/bin/opencode"].find((path) => existsSync(path));

async function waitUntil(check: () => Promise<boolean> | boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("condition not met in time");
}

test("OpenCode starts the scoped Orvlet MCP server and it closes with the agent", async (t) => {
  if (!OPENCODE) {
    t.skip("OpenCode is not installed on this Mac.");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3100-opencode-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = join(dir, "mcp.pid");
  const script = join(dir, "bridge.sh");
  const bridgeFile = join(dir, "bridge.json");
  await writeFile(bridgeFile, JSON.stringify({ version: 1, socketPath: join(dir, "missing.sock"), token: "x", pid: process.pid }), { mode: 0o600 });
  await writeFile(
    script,
    `#!/bin/sh
echo $$ > "$MARKER"
exec "$NODE" "$CLI" mcp serve --tools list_workspaces,get_task --label OpenCode --bridge-file "$BRIDGE"
`,
    { mode: 0o755 },
  );
  const connection = await AcpAgentConnection.start({
    agentId: "opencode",
    title: "OpenCode",
    command: OPENCODE,
    args: ["acp"],
    cwd: dir,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
    installHint: "",
    clientVersion: "test",
    mcpServers: [
      {
        name: "orvlet",
        command: script,
        args: [],
        env: [
          { name: "MARKER", value: marker },
          { name: "NODE", value: process.execPath },
          { name: "CLI", value: CLI_DIST },
          { name: "BRIDGE", value: bridgeFile },
        ],
      },
    ],
  });
  let pid: number | undefined;
  try {
    const session = await connection.newSession(dir);
    assert.match(session, /^ses_/u);
    console.log(`OpenCode ACP session ${session} accepted the scoped Orvlet MCP server`);
    await waitUntil(async () => {
      try {
        pid = Number.parseInt((await readFile(marker, "utf8")).trim(), 10);
        return Number.isInteger(pid) && pid > 0;
      } catch {
        return false;
      }
    }, 15_000);
    assert.ok(pid, "the real agent started the scoped bridge");
    assert.doesNotThrow(() => process.kill(pid!, 0));
    console.log(`scoped MCP server pid ${pid} is running under OpenCode`);
  } finally {
    await connection.close();
  }
  await waitUntil(() => {
    try {
      process.kill(pid!, 0);
      return false;
    } catch {
      return true;
    }
  }, 10_000).catch(() => {
    // A kept descendant can outlive a hard exit; report it rather than pretending it closed.
    assert.fail(`the MCP bridge ${pid} survived the agent close`);
  });
  console.log(`scoped MCP server pid ${pid} exited when the agent closed`);
});
