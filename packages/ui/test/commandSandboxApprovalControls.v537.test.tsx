import { testDom } from "./domGlobals.js";
// Approval controls in Settings → Command sandbox and the MCP read-only switch
// (specs/approval-controls.md; ledger rows 1739, 1747, 1813, 1821, 1890).
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { CommandSandboxPolicy } from "@orvlet/shared/command-sandbox";
import {
  CommandSandboxApprovalControlsRows,
  parseDenyReadDraft,
} from "../src/settings/CommandSandboxApprovalControlsRows.js";
import { McpServerLimitsFields } from "../src/settings/McpServerLimitsFields.js";
import { EMPTY_FORM } from "../src/settings/mcpSettingsShared.js";
import { formToLimits, limitsToForm } from "../src/settings/mcpServerLimitsForm.js";

const POLICY: CommandSandboxPolicy = { mode: "workspace-write", network: "off", autoApprove: false };

test("deny-read drafts keep valid entries and name the invalid ones", () => {
  assert.deepEqual(parseDenyReadDraft("~/.ssh\n**/*.env\n\n~/.ssh"), { entries: ["~/.ssh", "**/*.env"], invalid: [] });
  assert.match(parseDenyReadDraft("../x").invalid[0] ?? "", /must not contain \.\./u);
});

test("the rows save deny-read paths, deletions and auto-reject kinds into the policy", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const saved: CommandSandboxPolicy[] = [];
  const onChange = async (policy: CommandSandboxPolicy) => {
    saved.push(policy);
  };
  try {
    await act(async () =>
      root.render(<CommandSandboxApprovalControlsRows title="Project" policy={{ ...POLICY, denyRead: ["~/.ssh"] }} disabled={false} testIdPrefix="p" onChange={onChange} />),
    );
    const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="p-deny-read"]')!;
    assert.equal(textarea.value, "~/.ssh");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="p-deletions"]')!.click());
    assert.equal(saved.at(-1)?.deletions, "mode");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="p-auto-reject-mcp"]')!.click());
    assert.deepEqual(saved.at(-1)?.autoReject, ["mcp"]);
    assert.deepEqual(saved.at(-1)?.denyRead, ["~/.ssh"], "other fields are kept");
  } finally {
    await act(async () => root.unmount());
  }
});

test("the MCP server switch stores autoApproveReadOnly", async () => {
  assert.equal(formToLimits({ ...limitsToForm({}), autoApproveReadOnly: true }).autoApproveReadOnly, true);
  assert.equal(limitsToForm({ autoApproveReadOnly: true }).autoApproveReadOnly, true);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const updates: unknown[] = [];
  try {
    await act(async () => root.render(<McpServerLimitsFields form={{ ...EMPTY_FORM }} update={(value) => updates.push(value)} />));
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Run read-only tools without asking"]')!.click());
    assert.deepEqual(updates, [{ autoApproveReadOnly: true }]);
  } finally {
    await act(async () => root.unmount());
  }
});
