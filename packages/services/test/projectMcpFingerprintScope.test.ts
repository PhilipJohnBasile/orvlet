// specs/project-config-trust.md, "Project MCP approvals cover the working folder and sandbox".
import assert from "node:assert/strict";
import test from "node:test";
import {
  projectMcpApprovalInfo,
  projectMcpLaunch,
  projectMcpLaunchCanonical,
} from "@orvlet/shared/project-mcp-approval";
import { buildProjectMcpApprovalRows } from "../../ui/src/settings/projectMcpApprovalRows.ts";

const base = { type: "stdio", command: "node", args: ["server.js"], cwd: "/work/app" };
const sandboxed = { ...base, sandbox: { mode: "read-only", network: "off" } };

test("the approved launch covers the working folder and the sandbox", () => {
  const canonical = (server: object) => projectMcpLaunchCanonical(server as never);
  assert.notEqual(canonical(base), canonical({ ...base, cwd: "/elsewhere" }), "folder");
  assert.notEqual(canonical(base), canonical(sandboxed), "adding or removing a sandbox");
  assert.notEqual(canonical(sandboxed), canonical({ ...base, sandbox: { mode: "workspace-write", network: "off" } }));
  assert.equal(canonical(sandboxed), canonical({ ...base, sandbox: { network: "off", mode: "read-only" } }), "key order");
  // An HTTP server is unchanged.
  assert.equal(
    canonical({ type: "http", url: "https://example.test/mcp" }),
    JSON.stringify({ transport: "http", url: "https://example.test/mcp", headers: [] }),
  );
});

test("Settings → MCP shows the folder and the sandbox of a command server", () => {
  const info = (server: object) =>
    projectMcpApprovalInfo(projectMcpLaunch(server as never)!, "a".repeat(64), { approved: false, reason: "needs_approval" });
  const rows = buildProjectMcpApprovalRows({
    boxed: { projectApproval: info(sandboxed) } as never,
    open: { projectApproval: info(base) } as never,
  });
  assert.equal(rows[0]!.name, "boxed");
  assert.equal(rows[0]!.cwd, "/work/app");
  assert.match(rows[0]!.sandbox ?? "", /"mode":"read-only"/u);
  assert.equal(rows[1]!.sandbox, "None");
});
