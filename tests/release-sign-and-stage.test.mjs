// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  resolveSigningIdentity,
  signAndStageRelease,
  validateFeedKeyFile,
} from "../scripts/release-sign-and-stage-lib.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

async function writeDummyDmg(path) {
  const buf = Buffer.alloc(1024, 0);
  buf.write("koly", buf.length - 512, "latin1");
  await writeFile(path, buf);
}

async function writeDummyEd25519Key(path, mode = 0o600) {
  const { privateKey } = generateKeyPairSync("ed25519");
  await writeFile(path, privateKey.export({ type: "pkcs8", format: "pem" }), { mode });
  await chmod(path, mode);
}

test("validateFeedKeyFile enforces 0600 permissions and Ed25519 key type", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-sign-key-test-"));
  try {
    const goodKey = join(scratch, "good.pem");
    await writeDummyEd25519Key(goodKey, 0o600);
    assert.equal(await validateFeedKeyFile(goodKey), goodKey);

    const openKey = join(scratch, "open.pem");
    await writeDummyEd25519Key(openKey, 0o644);
    await assert.rejects(() => validateFeedKeyFile(openKey), /permissions are too open/u);

    const rsaKey = join(scratch, "rsa.pem");
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    await writeFile(rsaKey, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    await chmod(rsaKey, 0o600);
    await assert.rejects(() => validateFeedKeyFile(rsaKey), /must be an Ed25519 key/u);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("resolveSigningIdentity auto-selects a unique Developer ID and fails closed on 0 or multiple", async () => {
  assert.equal(await resolveSigningIdentity("Developer ID Application: Explicit (AAA)"), "Developer ID Application: Explicit (AAA)");

  const one = await resolveSigningIdentity(undefined, async () => ({
    stdout: '  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: Example Corp (TEAM123456)"\n',
    stderr: "",
  }));
  assert.equal(one, "Developer ID Application: Example Corp (TEAM123456)");

  await assert.rejects(
    () => resolveSigningIdentity(undefined, async () => ({ stdout: "0 valid identities found\n", stderr: "" })),
    /no valid Developer ID Application identity/u,
  );
  await assert.rejects(
    () =>
      resolveSigningIdentity(undefined, async () => ({
        stdout: [
          '  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: Corp A (A1)"',
          '  2) BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB "Developer ID Application: Corp B (B2)"',
        ].join("\n"),
        stderr: "",
      })),
    /multiple Developer ID Application identities/u,
  );
});

test("signAndStageRelease validates inputs, plans exact commands in dry-run, and runs in order", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-sign-stage-test-"));
  try {
    const dmg = join(scratch, "Orvlet.dmg");
    const key = join(scratch, "feed.pem");
    const out = join(scratch, "stage-out");
    await writeDummyDmg(dmg);
    await writeDummyEd25519Key(key, 0o600);

    const mockSecurity = async (cmd) => {
      if (cmd === "security") {
        return {
          stdout: '  1) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "Developer ID Application: Example Corp (TEAM123456)"\n',
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };

    // Refuse inside-repo --out, missing --notary-profile, and mismatched/empty official feed key BEFORE codesign.
    await assert.rejects(
      () =>
        signAndStageRelease({
          repoRoot: REPO_ROOT,
          dmg,
          out: join(REPO_ROOT, "tmp-out"),
          feedKey: key,
          notaryProfile: "p",
          allowUnmatchedFeedKey: true,
          dryRun: true,
          exec: mockSecurity,
        }),
      /must be outside the repository/u,
    );
    await assert.rejects(
      () =>
        signAndStageRelease({
          repoRoot: REPO_ROOT,
          dmg,
          out,
          feedKey: key,
          allowUnmatchedFeedKey: true,
          dryRun: true,
          exec: mockSecurity,
        }),
      /--notary-profile/u,
    );

    const keyCheckCalls = [];
    await assert.rejects(
      () =>
        signAndStageRelease({
          repoRoot: REPO_ROOT,
          dmg,
          out,
          feedKey: key,
          notaryProfile: "orvlet-notary",
          exec: async (cmd, args) => {
            if (cmd === "security") return mockSecurity(cmd);
            keyCheckCalls.push([cmd, args[0]]);
            return { stdout: "", stderr: "" };
          },
        }),
      /OFFICIAL_RELEASE_FEED\.publicKey/u,
    );
    assert.deepEqual(keyCheckCalls, [], "codesign/notarytool must not run when official feed key check fails");

    // Dry-run returns ordered command plan and honors custom --releases-repo (e.g. PhilipJohnBasile/orvlet).
    const dry = await signAndStageRelease({
      repoRoot: REPO_ROOT,
      dmg,
      out,
      feedKey: key,
      notaryProfile: "orvlet-notary",
      releasesRepo: "PhilipJohnBasile/orvlet",
      allowUnmatchedFeedKey: true,
      dryRun: true,
      exec: mockSecurity,
    });
    assert.equal(dry.status, "dry-run");
    assert.equal(dry.releasesRepo, "PhilipJohnBasile/orvlet");
    assert.deepEqual(dry.commands.map((c) => c.step), [
      "codesign-dmg",
      "notarize-dmg",
      "staple-dmg",
      "validate-staple",
      "verify-codesign-dmg",
    ]);

    // When --app is provided, codesign verification runs pre-notarize and spctl doctor runs AFTER stapling.
    const appDir = join(scratch, "Orvlet.app");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(appDir, { recursive: true });
    const dryWithApp = await signAndStageRelease({
      repoRoot: REPO_ROOT,
      dmg,
      app: appDir,
      out,
      feedKey: key,
      notaryProfile: "orvlet-notary",
      allowUnmatchedFeedKey: true,
      dryRun: true,
      exec: mockSecurity,
    });
    assert.deepEqual(dryWithApp.commands.map((c) => c.step), [
      "verify-codesign-app",
      "codesign-dmg",
      "notarize-dmg",
      "staple-dmg",
      "validate-staple",
      "doctor-app",
      "verify-codesign-dmg",
    ]);

    // Dirty working tree is refused BEFORE codesign or notarytool runs.
    const dirtyCalls = [];
    await assert.rejects(
      () =>
        signAndStageRelease({
          repoRoot: REPO_ROOT,
          dmg,
          out,
          feedKey: key,
          notaryProfile: "orvlet-notary",
          allowUnmatchedFeedKey: true,
          exec: async (cmd, args) => {
            if (cmd === "security") return mockSecurity(cmd);
            if (cmd === "git" && args.includes("status")) return { stdout: " M README.md\n", stderr: "" };
            dirtyCalls.push([cmd, args[0]]);
            return { stdout: "", stderr: "" };
          },
        }),
      /working tree has uncommitted changes/u,
    );
    assert.deepEqual(dirtyCalls, [], "codesign/notarytool must not run on a dirty tree");

    // Real execution runs each step in order and calls stageRelease with requireNotarized: true.
    const calls = [];
    let stagedOpts = null;
    const res = await signAndStageRelease({
      repoRoot: REPO_ROOT,
      dmg,
      out,
      feedKey: key,
      notaryProfile: "orvlet-notary",
      allowUnmatchedFeedKey: true,
      exec: async (cmd, args) => {
        if (cmd === "security") return mockSecurity(cmd);
        if (cmd === "git" && args.includes("status")) return { stdout: "", stderr: "" };
        calls.push([cmd, args[0]]);
        return { stdout: "", stderr: "" };
      },
      stageRelease: async (opts) => {
        stagedOpts = opts;
        return { version: "2026.12.7", assets: [{ name: "Orvlet.dmg" }] };
      },
    });
    assert.equal(res.status, "staged");
    assert.deepEqual(calls, [
      ["codesign", "--sign"],
      ["xcrun", "notarytool"],
      ["xcrun", "stapler"],
      ["xcrun", "stapler"],
      ["codesign", "--verify"],
    ]);
    assert.equal(stagedOpts.requireNotarized, true);
    assert.equal(stagedOpts.feedKey, key);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});
