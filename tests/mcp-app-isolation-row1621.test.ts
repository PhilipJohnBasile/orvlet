// Run with: pnpm exec tsx --test tests/mcp-app-isolation-row1621.test.ts
// Row 1621 (specs/mcp-apps.md, "Isolation (the account-isolation equivalent)"): Orvlet has no in-app
// accounts; an MCP App's origin is derived from the workspace key, server and resource, so the same
// server and resource in two workspaces (or two remote identities on one path) are two origins.
import assert from "node:assert/strict";
import test from "node:test";
import { isMcpAppHost, resolveMcpAppHost } from "../packages/desktop/src/main/artifacts/artifactSandboxPolicy.ts";
import { resolveArtifactWorkspaceKey } from "../packages/ui/src/artifacts/openArtifactSidePane.ts";

test("the same server and resource in two workspaces mount under two origins", () => {
  const app = { serverName: "board", resourceUri: "ui://board/app" };
  const first = resolveMcpAppHost({ workspaceKey: "/Users/me/project-a", ...app });
  const second = resolveMcpAppHost({ workspaceKey: "/Users/me/project-b", ...app });
  assert.notEqual(first, second);
  assert.ok(isMcpAppHost(first) && isMcpAppHost(second));
  assert.equal(resolveMcpAppHost({ workspaceKey: "/Users/me/project-a", ...app }), first, "stable for one workspace");
  // Different server or resource in one workspace: different origins too.
  assert.notEqual(resolveMcpAppHost({ workspaceKey: "/Users/me/project-a", serverName: "other", resourceUri: app.resourceUri }), first);
  assert.notEqual(resolveMcpAppHost({ workspaceKey: "/Users/me/project-a", serverName: "board", resourceUri: "ui://board/other" }), first);
});

test("remote identities on the same path are separate workspace keys and so separate origins", () => {
  const path = "/srv/repo";
  const remoteA = resolveArtifactWorkspaceKey({ workspacePath: path, workspaceIdentity: "remote:host-a:/srv/repo" });
  const remoteB = resolveArtifactWorkspaceKey({ workspacePath: path, workspaceIdentity: "remote:host-b:/srv/repo" });
  const local = resolveArtifactWorkspaceKey({ workspacePath: path });
  assert.equal(local, path);
  assert.notEqual(remoteA, remoteB, "a path alone is not a remote workspace identity");
  const app = { serverName: "board", resourceUri: "ui://board/app" };
  const hosts = new Set([remoteA, remoteB, local].map((workspaceKey) => resolveMcpAppHost({ workspaceKey, ...app })));
  assert.equal(hosts.size, 3);
});
