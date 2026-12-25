// specs/interrupted-terminal-scrollback-v153-row-1230.md, "Redaction happens before any cut": the
// independent review's repro (review-c/pem.test.mts) — a private key printed in a terminal whose
// BEGIN line falls before the kept 20 lines leaked 18 of 26 body lines. The whole capture is now
// redacted first, and key bodies without a header are removed too.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import {
  captureInterruptedTerminalSnapshot,
  redactHeaderlessKeyBodies,
} from "../src/terminal/interruptedTerminalSnapshot-v153-row-1230.js";

const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const body = pem.split("\n").filter((line) => line && !line.startsWith("-----"));

function tail(text: string): string {
  const snapshot = captureInterruptedTerminalSnapshot(
    [{ terminalId: "t1", workspaceKey: "/w", createdAt: 1, output: { snapshot: () => ({ text, dropped: false }) } }],
    "/w",
  );
  return snapshot?.terminals[0]?.outputTail ?? "";
}

test("a PEM key whose BEGIN line is cut off by the 20-line bound leaks no body line (review repro)", () => {
  assert.ok(body.length > 20, "the key is longer than the kept lines");
  const output = tail(`$ cat key.pem\r\n${pem.replace(/\n/gu, "\r\n")}$ `);
  const leaked = body.filter((line) => output.includes(line)).length;
  assert.equal(leaked, 0, `leaked ${leaked} of ${body.length} key lines`);
  assert.match(output, /\[REDACTED\]/u);
});

test("a key body whose header the output ring already dropped is removed too", () => {
  const headless = body.slice(5).join("\r\n") + "\r\n-----END PRIVATE KEY-----\r\n$ ";
  const output = tail(headless);
  assert.equal(body.slice(5).filter((line) => output.includes(line)).length, 0);
  // Without any header or footer at all.
  const bare = tail(`build ok\r\n${body.slice(3, 12).join("\r\n")}\r\ndone\r\n`);
  assert.equal(body.slice(3, 12).filter((line) => bare.includes(line)).length, 0);
  assert.match(bare, /build ok/u);
  assert.match(bare, /done/u);
});

test("ordinary output, hexadecimal ids and short words are kept", () => {
  const lines = [
    "commit 4f2a9c0d1e2b3a4f5c6d7e8f9a0b1c2d3e4f5a6b",
    "4f2a9c0d1e2b3a4f5c6d7e8f9a0b1c2d3e4f5a6b",
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "Compiling module",
    "ok",
  ];
  assert.deepEqual(redactHeaderlessKeyBodies(lines), lines);
  assert.deepEqual(redactHeaderlessKeyBodies(["ABCdef123456ghiJKL"]), ["ABCdef123456ghiJKL"], "a single short token line is kept");
});

// The second review's over-redaction repro (review-c/over.test.mts).
test("OpenSSH bodies without header are removed; paths, identifiers, hashes and readable base64 are kept", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "orvlet-ssh-key-"));
  try {
    execFileSync("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "fixture", "-f", join(dir, "ed")]);
    const ed = readFileSync(join(dir, "ed"), "utf8");
    const edBody = ed.split("\n").filter((line) => line && !line.startsWith("-----"));
    const noFirst = tail(`${edBody.slice(1).join("\r\n")}\r\n$ `);
    assert.equal(edBody.slice(1).filter((line) => noFirst.includes(line)).length, 0, "OpenSSH body without its first line");
    const lastOnly = tail(`${edBody.slice(-1).join("\r\n")}\r\n-----END OPENSSH PRIVATE KEY-----\r\n$ `);
    assert.equal(lastOnly.includes(edBody.at(-1)!), false, "a single body line above the footer");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const samples: Record<string, string> = {
    "git log --oneline": "a1b2c3d feat: x\n9f8e7d6 fix: y",
    "full hashes": "e035f56e2d68d0fe6c275cd18ee8103ea8eed75f\n8409d9715c4c69e4642ff04a5c5250e733e6e15a",
    "dir paths": "src/components/Button2/Primary\nsrc/components/Button3/Secondary",
    "abs paths": "/Users/someone/git/Orvlet2/packages\n/Users/someone/git/Orvlet3/packages",
    "camel ids": "ProductProjectionLeafSteering1\nProductProjectionLeafSteering2",
    "base64 of public text": Buffer.from("hello world this is a public readme text, nothing secret at all here ok").toString("base64"),
    "ssh public key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeFakeFakeFakeFakeFakeFakeFakeFake user@host",
    "npm integrity": "sha512-Q2xvdWRmbGFyZSBpcyBhIGdyZWF0IGNvbXBhbnkgYW5kIEkgbG92ZSBpdA==",
    "long dotted path": "packages/services/src/terminal/interruptedTerminalSnapshot-v153-row-1230.ts",
  };
  for (const [name, text] of Object.entries(samples)) {
    const output = tail(`${text.replace(/\n/gu, "\r\n")}\r\n$ `);
    assert.equal(output.includes("[REDACTED]"), false, `${name} is kept: ${output}`);
  }
});
