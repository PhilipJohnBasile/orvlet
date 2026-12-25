// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/bash-readonly-sed.test.ts
// A sed (or uniq) command runs without approval only when it cannot write a file or run a command: the
// w/W/e commands after any address and the w/e flags of s make it ask (specs/standalone-desktop.md,
// approvals; specs/agent-profiles.md, read-only profiles).
import assert from "node:assert/strict";
import test from "node:test";
import { PermissionService } from "../src/permission/service.ts";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { isRuntimeReadOnlyBashCommand } from "../src/tool/handlers/bash-semantics.ts";

const WRITES = [
  "sed 's/a/b/w out' a",
  "sed 's|a|b|w out' a",
  "sed -e 's/a/b/gw /tmp/x' a",
  "sed -n '/x/w out' a",
  "sed -n '/x/,/y/w out' a",
  "sed -n '\\,x,w out' a",
  "sed 'W out' a",
  "sed '1e id' a",
  "sed 's/a/id/e' a",
  "sed -n 'p;w out' a",
  "sed '$!w out' a",
  "sed -n '1w out' a",
  "sed -n '/x/{w out\n}' a",
  "sed --expression='/x/w out' a",
  "sed 's/a/b' a",
  "uniq input.txt output.txt",
  "uniq -c -f 1 input.txt output.txt",
];

const READS = [
  "sed -n 1,5p a",
  "sed 's/a/b/g' a",
  "sed 's/name/fine/' a",
  "sed -n '/foo/p' a",
  "sed 'y/abc/xyz/' a",
  "sed -E 's/(a|b)+/x/2g' a",
  "sed -n '/start/,/end/{p;}' a",
  "sed '1d;$d' a",
  "sed -n '$=' a",
  "sed '/^#/d' a",
  "sed 's/\\/usr/\\/opt/g' a",
  "uniq input.txt",
  "uniq -c -f 1 input.txt",
  "sort a | uniq -c",
];

for (const command of WRITES) {
  test(`sed that can write or run a command is not read-only: ${command}`, () => {
    assert.equal(isRuntimeReadOnlyBashCommand(command), false);
    const input = { command };
    const capability = resolveRuntimePermissionCapability(bashToolEntry, input, {
      workspaceRoot: "/work",
      workingDirectory: "/work",
    });
    const service = new PermissionService();
    assert.equal(
      service.checkPermission({ toolName: "Bash", input, riskLevel: "high", mode: "build" }, capability, null)
        .decision,
      "ask",
    );
    assert.equal(
      service.checkPermission(
        { toolName: "Bash", input, riskLevel: "high", mode: "yolo", readOnlyProfileName: "Reviewer" },
        capability,
        null,
      ).decision,
      "deny",
      "a read-only profile refuses it even under Full access",
    );
  });
}

for (const command of READS) {
  test(`sed that only prints stays read-only: ${command}`, () => {
    assert.equal(isRuntimeReadOnlyBashCommand(command), true);
  });
}
