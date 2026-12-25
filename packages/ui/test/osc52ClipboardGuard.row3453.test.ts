// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row #3453: xterm ClipboardAddon OSC 52 per-host SSH consent provider and target parser.
import assert from "node:assert/strict";
import test from "node:test";
import type { ClipboardSelectionType } from "@xterm/addon-clipboard";
import {
  OSC52_MAX_CLIPBOARD_BYTES,
  createOsc52ClipboardProvider,
  parseRemoteSshHostFromCommand,
  parseRemoteSshHostFromWorkspaceIdentity,
  resolveTerminalOsc52Target,
  type PendingOsc52ClipboardRequest,
} from "../src/terminal/osc52ClipboardGuard.ts";

const SYSTEM_CLIPBOARD = "c" as ClipboardSelectionType;

test("row 3453: parses remote SSH host from workspace identities and active SSH/mosh commands", () => {
  assert.equal(
    parseRemoteSshHostFromWorkspaceIdentity("remote:ssh:Build-Box.Internal:22:dev:/srv/app"),
    "build-box.internal",
  );
  assert.equal(parseRemoteSshHostFromWorkspaceIdentity("ssh://alice@prod.example.com:2222/work"), "prod.example.com");
  assert.equal(parseRemoteSshHostFromWorkspaceIdentity("/Users/dev/project"), null);

  assert.equal(
    parseRemoteSshHostFromCommand("ssh -p 2222 -i ~/.ssh/id_ed25519 alice@prod.example.com"),
    "prod.example.com",
  );
  assert.equal(parseRemoteSshHostFromCommand("sudo -E ssh -A bastion.internal ls"), "bastion.internal");
  assert.equal(parseRemoteSshHostFromCommand("mosh --ssh='ssh -p 22' dev@gpu-box.lan"), "gpu-box.lan");
  assert.equal(parseRemoteSshHostFromCommand("sshpass -p secret ssh root@10.0.0.42"), "10.0.0.42");
  assert.equal(parseRemoteSshHostFromCommand("ls -la"), null);

  assert.deepEqual(
    resolveTerminalOsc52Target({
      workspaceIdentity: "remote:ssh:stage.example.com:22:u:/repo",
      remoteForeground: false,
      runningCommands: [],
    }),
    { isRemoteSsh: true, hostId: "stage.example.com" },
  );
  assert.deepEqual(
    resolveTerminalOsc52Target({
      remoteForeground: true,
      runningCommands: [],
    }),
    { isRemoteSsh: true, hostId: "ssh-remote" },
  );
  assert.deepEqual(
    resolveTerminalOsc52Target({
      workspaceIdentity: "/Users/dev/project",
      remoteForeground: false,
      runningCommands: ["git status"],
    }),
    { isRemoteSsh: false, hostId: "local" },
  );
});

test("row 3453: OSC 52 clipboard provider prompts for unknown SSH hosts, respects allow/deny, enforces 256 KiB cap, and guards remote reads", async () => {
  const written: string[] = [];
  const prompts: PendingOsc52ClipboardRequest[] = [];
  const blocked: Array<{ hostId: string; operation: "read" | "write" }> = [];
  const policy = new Map<string, "allow" | "deny">();
  let currentTarget = { isRemoteSsh: false, hostId: "local" };

  const provider = createOsc52ClipboardProvider({
    getTarget: () => currentTarget,
    evaluateConsent: async ({ hostId, isRemoteSsh, byteLength }) => {
      if (byteLength > OSC52_MAX_CLIPBOARD_BYTES) {
        return { decision: "deny", hostKey: hostId, reason: "oversized" };
      }
      if (!isRemoteSsh) return { decision: "allow", hostKey: hostId, reason: "local" };
      const saved = policy.get(hostId);
      if (saved) return { decision: saved, hostKey: hostId, reason: `remembered:${saved}` };
      return { decision: "prompt", hostKey: hostId, reason: "consent required" };
    },
    writeSystemClipboard: async (text) => {
      written.push(text);
    },
    readSystemClipboard: async () => "sensitive-local-secret",
    onPromptRequired: (req) => {
      prompts.push(req);
    },
    onBlocked: (details) => {
      blocked.push({ hostId: details.hostId, operation: details.operation });
    },
  });

  // 1. Local shell within 256 KiB writes directly.
  await provider.writeText(SYSTEM_CLIPBOARD, "local copy");
  assert.deepEqual(written, ["local copy"]);

  // 2. Oversized payload (>256 KiB) is denied even locally.
  await provider.writeText(SYSTEM_CLIPBOARD, "x".repeat(OSC52_MAX_CLIPBOARD_BYTES + 1));
  assert.deepEqual(written, ["local copy"]);
  assert.equal(blocked.length, 1);

  // 3. Unknown remote SSH host triggers prompt without touching system clipboard, and blocks silent reads.
  currentTarget = { isRemoteSsh: true, hostId: "prod.example.com" };
  await provider.writeText(SYSTEM_CLIPBOARD, "from-ssh");
  assert.deepEqual(written, ["local copy"]);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]?.hostId, "prod.example.com");
  assert.equal(prompts[0]?.text, "from-ssh");

  assert.equal(await provider.readText(SYSTEM_CLIPBOARD), "");
  assert.equal(blocked.at(-1)?.operation, "read");

  // 4. A remembered approval applies only to writes.
  policy.set("prod.example.com", "allow");
  await provider.writeText(SYSTEM_CLIPBOARD, "allowed-from-ssh");
  assert.deepEqual(written, ["local copy", "allowed-from-ssh"]);
  assert.equal(await provider.readText(SYSTEM_CLIPBOARD), "");
  assert.equal(blocked.at(-1)?.operation, "read");

  // 5. Remembered deny blocks silently without prompting.
  policy.set("untrusted.host", "deny");
  currentTarget = { isRemoteSsh: true, hostId: "untrusted.host" };
  await provider.writeText(SYSTEM_CLIPBOARD, "blocked-from-ssh");
  assert.equal(prompts.length, 1);
  assert.deepEqual(written, ["local copy", "allowed-from-ssh"]);
  assert.equal(blocked.at(-1)?.hostId, "untrusted.host");
});

test("SSH queries never consult write consent or the clipboard, even after an allowed write", async () => {
  const calls: string[] = [];
  let remote = true;
  const provider = createOsc52ClipboardProvider({
    getTarget: () => ({ isRemoteSsh: remote, hostId: remote ? "fixture.invalid" : "local" }),
    evaluateConsent: async ({ hostId }) => {
      calls.push("allow-write");
      return { hostKey: hostId, decision: "allow", reason: "Remembered write" };
    },
    writeSystemClipboard: async () => { calls.push("write"); },
    readSystemClipboard: async () => { calls.push("read"); return "synthetic"; },
    onPromptRequired: () => assert.fail("No prompt expected"),
    onBlocked: ({ hostId, operation }) => calls.push(`blocked-${operation}-${hostId}`),
  });
  await provider.writeText(SYSTEM_CLIPBOARD, "synthetic");
  assert.equal(await provider.readText(SYSTEM_CLIPBOARD), "");
  assert.deepEqual(calls, ["allow-write", "write", "blocked-read-fixture.invalid"]);
  remote = false;
  assert.equal(await provider.readText(SYSTEM_CLIPBOARD), "synthetic");
  assert.equal(calls.at(-1), "read");
});
