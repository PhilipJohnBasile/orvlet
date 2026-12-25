import { testDom } from "./domGlobals.js";
// Unix socket allow and deny entries in Settings > Command sandbox (specs/command-sandbox.md,
// "Unix sockets"; ledger row 1898).
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { CommandSandboxPolicy } from "@orvlet/shared/command-sandbox";
import { commandSandboxPolicySchema } from "@orvlet/shared/command-sandbox";
import {
  CommandSandboxApprovalControlsRows,
  parseMaskedFilesDraft,
  parseUnixSocketDraft,
} from "../src/settings/CommandSandboxApprovalControlsRows.js";

const POLICY: CommandSandboxPolicy = { mode: "workspace-write", network: "off", autoApprove: false };

test("socket drafts keep valid entries and name the invalid ones", () => {
  assert.deepEqual(parseUnixSocketDraft("/var/run/docker.sock\n\n~/x.sock\n/var/run/docker.sock"), {
    entries: ["/var/run/docker.sock", "~/x.sock"],
    invalid: [],
  });
  assert.match(parseUnixSocketDraft("run/docker.sock").invalid[0] ?? "", /absolute/u);
  assert.match(parseUnixSocketDraft("/var/run/*.sock").invalid[0] ?? "", /wildcards/u);
});

test("the policy schema accepts socket entries and refuses unusable ones", () => {
  const ok = commandSandboxPolicySchema.safeParse({ ...POLICY, allowUnixSockets: ["/var/run/docker.sock"], denyUnixSockets: ["~/a.sock"] });
  assert.equal(ok.success, true);
  assert.equal(commandSandboxPolicySchema.safeParse({ ...POLICY, allowUnixSockets: ["docker.sock"] }).success, false);
});

test("the rows save allowed and denied sockets into the policy and keep other fields", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const saved: CommandSandboxPolicy[] = [];
  const onChange = async (policy: CommandSandboxPolicy) => {
    saved.push(policy);
  };
  try {
    await act(async () =>
      root.render(
        <CommandSandboxApprovalControlsRows
          title="Project"
          policy={{ ...POLICY, denyRead: ["~/.ssh"], denyUnixSockets: ["~/agent.sock"] }}
          disabled={false}
          testIdPrefix="p"
          onChange={onChange}
        />,
      ),
    );
    const deny = container.querySelector<HTMLTextAreaElement>('[data-testid="p-deny-sockets"]')!;
    assert.equal(deny.value, "~/agent.sock");
    const allow = container.querySelector<HTMLTextAreaElement>('[data-testid="p-allow-sockets"]')!;
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(allow, "/var/run/docker.sock");
      allow.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="p-allow-sockets-save"]')!.click());
    assert.deepEqual(saved.at(-1)?.allowUnixSockets, ["/var/run/docker.sock"]);
    assert.deepEqual(saved.at(-1)?.denyUnixSockets, ["~/agent.sock"]);
    assert.deepEqual(saved.at(-1)?.denyRead, ["~/.ssh"]);
  } finally {
    await act(async () => root.unmount());
  }
});

// Row 1809: credential files shown masked.

test("masked-file drafts: whole files, patterns, merged lines and invalid entries", () => {
  assert.deepEqual(parseMaskedFilesDraft("~/.aws/credentials :: AKIA[0-9A-Z]{16}\n~/.aws/credentials :: wJal\n~/.config/gh/hosts.yml"), {
    entries: [{ path: "~/.aws/credentials", spans: ["AKIA[0-9A-Z]{16}", "wJal"] }, { path: "~/.config/gh/hosts.yml" }],
    invalid: [],
  });
  assert.deepEqual(parseMaskedFilesDraft("/a/b :: x\n/a/b").entries, [{ path: "/a/b" }]);
  assert.match(parseMaskedFilesDraft("~/.aws/*").invalid[0] ?? "", /exactly/u);
  assert.match(parseMaskedFilesDraft("/a :: (").invalid[0] ?? "", /valid regular expression/u);
});

test("the rows save masked credential files into the policy", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const saved: CommandSandboxPolicy[] = [];
  try {
    await act(async () =>
      root.render(
        <CommandSandboxApprovalControlsRows
          title="Project"
          policy={{ ...POLICY, maskedFiles: [{ path: "~/.aws/credentials", spans: ["AKIA\\w+"] }] }}
          disabled={false}
          testIdPrefix="m"
          onChange={async (policy) => {
            saved.push(policy);
          }}
        />,
      ),
    );
    const area = container.querySelector<HTMLTextAreaElement>('[data-testid="m-masked-files"]')!;
    assert.equal(area.value, "~/.aws/credentials :: AKIA\\w+");
    const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(area, "~/.aws/credentials :: AKIA\\w+\n~/.npmrc");
      area.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="m-masked-files-save"]')!.click());
    assert.deepEqual(saved.at(-1)?.maskedFiles, [{ path: "~/.aws/credentials", spans: ["AKIA\\w+"] }, { path: "~/.npmrc" }]);
  } finally {
    await act(async () => root.unmount());
  }
});
