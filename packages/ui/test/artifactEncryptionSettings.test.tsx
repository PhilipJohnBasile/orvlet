// specs/encrypted-storage.md, "Artifact and review encryption": Settings → Data & storage →
// Encryption → Encrypt artifacts and review comments. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/artifactEncryptionSettings.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Emitter } from "@orvlet/rpc";
import type { ArtifactEncryptionStatus, IServiceAccessor } from "@orvlet/services";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { ArtifactEncryptionSettings } from "../src/settings/ArtifactEncryptionSettings.js";
import {
  describeArtifactEncryption,
  describeArtifactEncryptionScopes,
} from "../src/settings/useArtifactEncryption.js";
import {
  ARTIFACT_ENCRYPTION_KEY_LOSS_WARNING,
  ARTIFACT_ENCRYPTION_READABLE_NOTE,
  ENCRYPTED_STORAGE_READABLE_NOTE,
} from "../src/settings/encryptedStorageCopy.js";

const OFF: ArtifactEncryptionStatus = {
  mode: "plaintext",
  scopes: { artifacts: false, reviewComments: false },
  keyAvailable: true,
  conversion: null,
};
const ON: ArtifactEncryptionStatus = {
  mode: "encrypted",
  scopes: { artifacts: true, reviewComments: false },
  keyAvailable: true,
  keyId: "0123456789abcdef",
  keyCreatedAt: new Date(2026, 9, 1, 12).getTime(),
  conversion: null,
};

function fakeService(initial: ArtifactEncryptionStatus) {
  const calls: Array<{ name: string; args: unknown[] }> = [];
  const changes = new Emitter<ArtifactEncryptionStatus>();
  let status = initial;
  const reply = (name: string, next: ArtifactEncryptionStatus) => async (...args: unknown[]) => {
    calls.push({ name, args });
    status = next;
    return status;
  };
  return {
    calls,
    fire: (next: ArtifactEncryptionStatus) => changes.fire(next),
    service: {
      getArtifactStatus: async () => status,
      enableArtifactEncryption: reply("enable", { ...ON, conversion: { reason: "encrypt", running: true, done: 1, total: 4 } }),
      disableArtifactEncryption: reply("disable", { ...OFF, conversion: { reason: "decrypt", running: true, done: 0, total: 4 } }),
      rotateArtifactKey: reply("rotate", { ...ON, conversion: { reason: "rotate", running: true, done: 0, total: 4 } }),
      resumeArtifactConversion: reply("resume", { ...ON, conversion: { reason: "encrypt", running: true, done: 2, total: 4 } }),
      onDidChangeArtifactStatus: changes.event,
    },
  };
}

async function render(initial: ArtifactEncryptionStatus) {
  const fake = fakeService(initial);
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const services = { encryptedStorageService: fake.service } as unknown as IServiceAccessor;
  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <ArtifactEncryptionSettings />
      </ServiceProvider>,
    ),
  );
  await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  return { ...fake, root, container };
}

const byTestId = <T extends Element = HTMLElement>(id: string) =>
  testDom.window.document.querySelector<T & Element>(`[data-testid="${id}"]`);

async function click(id: string) {
  const element = byTestId<HTMLButtonElement>(id);
  assert.ok(element, `${id} exists`);
  await act(async () => {
    element.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

test("the status line names what is encrypted, the key, the conversion and a missing key", () => {
  assert.equal(describeArtifactEncryption(null), "Checking…");
  assert.match(describeArtifactEncryption(OFF), /^Off\./u);
  assert.match(describeArtifactEncryption(ON), /^On\. Artifact versions are encrypted\. Key created Oct 1, 2026\.$/u);
  assert.equal(describeArtifactEncryptionScopes({ artifacts: true, reviewComments: true }), "Artifact versions and review comments");
  assert.match(describeArtifactEncryption({ ...ON, keyAvailable: false }), /^Key unavailable\./u);
  assert.equal(
    describeArtifactEncryption({ ...ON, conversion: { reason: "rotate", running: true, done: 3, total: 9 } }),
    "Rotating the key… 3 of 9 files",
  );
  assert.equal(
    describeArtifactEncryption({ ...OFF, conversion: { reason: "decrypt", running: false, done: 0, total: 0, lastError: "1 encrypted file could not be opened" } }),
    "Decrypting stopped: 1 encrypted file could not be opened",
  );
  // The transcript note no longer says review comments are always unencrypted.
  assert.match(ENCRYPTED_STORAGE_READABLE_NOTE, /artifacts and review comments are encrypted only if you turn that on/u);
  assert.match(ARTIFACT_ENCRYPTION_READABLE_NOTE, /content hashes/u);
});

test("Turn on asks for a selection and the key-loss confirmation before encrypting", async () => {
  const view = await render(OFF);
  try {
    assert.match(byTestId("settings-artifact-encryption-status")?.textContent ?? "", /^Off\./u);
    await click("settings-artifact-encryption-enable");
    const dialog = byTestId("settings-artifact-encryption-dialog");
    assert.ok(dialog, "the dialog opens");
    assert.ok(dialog.textContent?.includes(ARTIFACT_ENCRYPTION_KEY_LOSS_WARNING));
    assert.equal(byTestId<HTMLButtonElement>("settings-artifact-encryption-confirm")?.disabled, true);
    await click("settings-artifact-encryption-understand");
    await click("settings-artifact-encryption-scope-review");
    assert.equal(byTestId<HTMLButtonElement>("settings-artifact-encryption-confirm")?.disabled, false);
    await click("settings-artifact-encryption-scope-artifacts");
    assert.equal(byTestId<HTMLButtonElement>("settings-artifact-encryption-confirm")?.disabled, true, "something must be selected");
    await click("settings-artifact-encryption-scope-artifacts");
    await click("settings-artifact-encryption-confirm");
    assert.deepEqual(view.calls, [{ name: "enable", args: [{ scopes: { artifacts: true, reviewComments: false } }] }]);
    assert.equal(byTestId("settings-artifact-encryption-status")?.textContent, "Encrypting… 1 of 4 files");
    assert.equal(byTestId("settings-artifact-encryption-enable"), null, "no command while it runs");
  } finally {
    await act(async () => view.root.unmount());
  }
});

test("while on: change the selection, rotate the key, turn off; Resume after a stop; nothing without the key", async () => {
  const view = await render(ON);
  try {
    await click("settings-artifact-encryption-rotate");
    await click("settings-artifact-encryption-rotate-confirm");
    assert.deepEqual(view.calls.map((call) => call.name), ["rotate"]);
    await act(async () => view.fire({ ...ON, conversion: { reason: "rotate", running: false, done: 2, total: 4, lastError: "Disk full" } }));
    assert.match(byTestId("settings-artifact-encryption-status")?.textContent ?? "", /Rotating the key stopped: Disk full/u);
    await click("settings-artifact-encryption-resume");
    assert.deepEqual(view.calls.map((call) => call.name), ["rotate", "resume"]);
    await act(async () => view.fire(ON));
    await click("settings-artifact-encryption-change");
    assert.equal(byTestId("settings-artifact-encryption-understand"), null, "no key-loss step when only the selection changes");
    await click("settings-artifact-encryption-scope-review");
    await click("settings-artifact-encryption-confirm");
    assert.deepEqual(view.calls.at(-1), { name: "enable", args: [{ scopes: { artifacts: true, reviewComments: true } }] });
    await act(async () => view.fire(ON));
    await click("settings-artifact-encryption-disable");
    await click("settings-artifact-encryption-disable-confirm");
    assert.equal(view.calls.at(-1)?.name, "disable");
    await act(async () => view.fire({ ...ON, keyAvailable: false }));
    assert.equal(byTestId<HTMLButtonElement>("settings-artifact-encryption-disable")?.disabled, true);
    assert.equal(byTestId("settings-artifact-encryption-rotate"), null);
    assert.equal(byTestId("settings-artifact-encryption-change"), null);
  } finally {
    await act(async () => view.root.unmount());
  }
});

test("the row is part of the Encryption settings and the artifact pane shows encrypted versions", async () => {
  const page = await readFile(new URL("../src/settings/EncryptedStorageSettings.tsx", import.meta.url), "utf8");
  assert.match(page, /<ArtifactEncryptionSettings \/>/u);
  const pane = await readFile(new URL("../src/artifacts/FileArtifactView.tsx", import.meta.url), "utf8");
  assert.match(pane, /data-testid="artifact-encrypted-at-rest"/u);
  assert.match(pane, /state\.mountUrl && !encryptedAtRest/u, "Open in browser is not offered for an encrypted version");
  const hook = await readFile(new URL("../src/artifacts/useFileArtifact.ts", import.meta.url), "utf8");
  assert.match(hook, /content\.encryptedAtRest === true \? \{ memoryOnly: true \}/u);
  assert.match(hook, /remoteWorkspace: true/u, "a remote workspace's mount is marked so local encryption leaves it alone");
  assert.match(pane, /if \(encryptedAtRest\) \{[\s\S]*Export an unencrypted PDF\?[\s\S]*if \(!approved\) return;[\s\S]*let url = state\.mountUrl/u, "Print / Export PDF discloses the plaintext file before the save dialog");
});
