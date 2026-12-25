import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  compileBoundaryListContract,
  exportBoundaryListJson,
  exportBoundaryListMarkdown,
  type BoundaryListContractInput,
} from "../src/boundary-list-contract.ts";
import { sha256HexUtf8 } from "../src/sha256-pure.ts";

function basePolicyInput(): BoundaryListContractInput {
  return {
    subjectKind: "scheduled-automation",
    subjectId: "auto-nightly-triage",
    subjectTitle: "Nightly issue triage",
    workspacePath: "/Users/dev/orvlet",
    additionalDirectories: ["/Users/dev/shared-docs"],
    sandbox: {
      mode: "workspace-write",
      network: "allowlist",
      autoApprove: false,
      extraWritableRoots: ["/Users/dev/tmp-artifacts"],
      allowedDomains: ["api.example.com", "*.internal.local"],
      networkPresets: ["github", "npm"],
      denyRead: ["~/.ssh", "/Users/dev/orvlet/.env"],
      outsideReads: "always-ask",
      outsideWrites: "block",
      deletions: "ask",
      autoReject: ["outside-write"],
    },
    sandboxEnforcement: "seatbelt",
    offlineMode: false,
    permissionMode: "ask",
    permissionRules: {
      deny: [{ toolName: "Bash", ruleContent: "rm -rf:*" }],
      ask: [{ toolName: "Bash", ruleContent: "git push:*" }],
      allow: [{ toolName: "Bash", ruleContent: "pnpm test:*" }],
    },
    enabledAppleConnectors: ["calendar", "messages"],
    mcpServers: [
      {
        name: "github-local",
        enabled: true,
        transport: "stdio",
        endpointOrCommand: "/usr/local/bin/github-mcp-server",
        sandboxed: true,
        allowedTools: ["list_issues", "read_pr"],
        deniedTools: ["delete_repo"],
      },
      {
        name: "disabled-server",
        enabled: false,
        transport: "http",
        endpointOrCommand: "https://unused.example.com/mcp?token=secret",
      },
    ],
  };
}

test("pure sha256HexUtf8 matches node:crypto SHA-256 exactly", () => {
  for (const sample of ["", "hello world", "Orvlet 🛡️ boundary — UTF-8", JSON.stringify({ a: 1, b: [2, 3] })]) {
    const expected = createHash("sha256").update(sample, "utf8").digest("hex");
    assert.equal(sha256HexUtf8(sample), expected);
  }
});

test("compileBoundaryListContract is deterministic and order-independent", () => {
  const first = compileBoundaryListContract(basePolicyInput());
  const reordered = compileBoundaryListContract({
    ...basePolicyInput(),
    sandbox: {
      ...basePolicyInput().sandbox,
      allowedDomains: ["*.internal.local", "api.example.com", "api.example.com"],
      networkPresets: ["npm", "github"],
      denyRead: ["/Users/dev/orvlet/.env", "~/.ssh"],
    },
    enabledAppleConnectors: ["messages", "calendar"],
    mcpServers: [
      {
        name: "github-local",
        enabled: true,
        transport: "stdio",
        endpointOrCommand: "/usr/local/bin/github-mcp-server",
        sandboxed: true,
        allowedTools: ["read_pr", "list_issues"],
        deniedTools: ["delete_repo"],
      },
    ],
  });

  assert.equal(first.fingerprintSha256.length, 64);
  assert.equal(first.fingerprintSha256, reordered.fingerprintSha256);
  assert.equal(exportBoundaryListJson(first), exportBoundaryListJson(reordered));
  assert.equal(exportBoundaryListMarkdown(first), exportBoundaryListMarkdown(reordered));
});

test("every sandbox, network, offline, permission, connector, MCP, and workspace identity change updates fingerprint immediately", () => {
  const baseline = compileBoundaryListContract(basePolicyInput());
  const variants: Array<{ name: string; input: BoundaryListContractInput }> = [
    {
      name: "sandbox mode read-only",
      input: { ...basePolicyInput(), sandbox: { ...basePolicyInput().sandbox, mode: "read-only" } },
    },
    {
      name: "network allowlist changed",
      input: {
        ...basePolicyInput(),
        sandbox: { ...basePolicyInput().sandbox, allowedDomains: ["api.example.com"] },
      },
    },
    {
      name: "work offline enabled",
      input: { ...basePolicyInput(), offlineMode: true },
    },
    {
      name: "permission rule added",
      input: {
        ...basePolicyInput(),
        permissionRules: {
          ...basePolicyInput().permissionRules,
          deny: [
            ...(basePolicyInput().permissionRules?.deny ?? []),
            { toolName: "WebFetch", ruleContent: "*" },
          ],
        },
      },
    },
    {
      name: "MCP tool filter tightened",
      input: {
        ...basePolicyInput(),
        mcpServers: [
          {
            name: "github-local",
            enabled: true,
            transport: "stdio",
            endpointOrCommand: "/usr/local/bin/github-mcp-server",
            sandboxed: true,
            allowedTools: ["list_issues"],
            deniedTools: ["delete_repo"],
          },
        ],
      },
    },
    {
      name: "Apple connector removed",
      input: { ...basePolicyInput(), enabledAppleConnectors: ["calendar"] },
    },
    {
      name: "remote workspaceIdentity differs from local path",
      input: { ...basePolicyInput(), workspaceIdentity: "remote:ssh:studio:/Users/dev/orvlet" },
    },
  ];

  const fingerprints = new Set<string>([baseline.fingerprintSha256]);
  for (const variant of variants) {
    const compiled = compileBoundaryListContract(variant.input);
    assert.notEqual(
      compiled.fingerprintSha256,
      baseline.fingerprintSha256,
      `${variant.name} must change fingerprint`,
    );
    fingerprints.add(compiled.fingerprintSha256);
  }
  assert.equal(fingerprints.size, variants.length + 1);

  // Verify Work Offline overrides network destinations and flags network connector tools.
  const offline = compileBoundaryListContract({ ...basePolicyInput(), offlineMode: true });
  assert.equal(offline.network.policyMode, "offline-override");
  assert.deepEqual(offline.network.allowedDestinations, []);
  const messagesConnector = offline.connectors.find((c) => c.id === "apple:messages")!;
  assert.ok(messagesConnector.blockedOfflineTools.includes("messages_send"));
  const messagesGate = offline.approvalGates.irreversibleActionGates.find(
    (g) => g.id === "gate:connector:apple:messages:messages_send",
  )!;
  assert.equal(messagesGate.enforcement, "blocked-offline");
});

test("Markdown and JSON exports include canonical scopes, gates, MCP filters, and omit disabled servers or URL secrets", () => {
  const input: BoundaryListContractInput = {
    ...basePolicyInput(),
    mcpServers: [
      ...(basePolicyInput().mcpServers ?? []),
      {
        name: "docs-http",
        enabled: true,
        transport: "http",
        endpointOrCommand: "https://docs.example.com/mcp?api_key=super-secret-value",
        allowedTools: ["search_docs"],
      },
    ],
  };
  const contract = compileBoundaryListContract(input);
  const md = exportBoundaryListMarkdown(contract);
  const json = exportBoundaryListJson(contract);

  assert.match(md, /# Agent Boundary List Contract: Nightly issue triage/);
  assert.match(md, new RegExp(contract.fingerprintSha256));
  assert.match(md, /api\.example\.com/);
  assert.match(md, /github\.com/);
  assert.match(md, /Permanent file or directory deletion/);
  assert.match(md, /github-local/);
  assert.doesNotMatch(md, /disabled-server/);
  assert.doesNotMatch(md, /super-secret-value/);
  assert.doesNotMatch(json, /super-secret-value/);

  const parsedJson = JSON.parse(json) as { fingerprintSha256: string; mcpServers: Array<{ name: string; endpointOrCommand: string }> };
  assert.equal(parsedJson.fingerprintSha256, contract.fingerprintSha256);
  const docsServer = parsedJson.mcpServers.find((s) => s.name === "docs-http")!;
  assert.equal(docsServer.endpointOrCommand, "https://docs.example.com/mcp");
});
