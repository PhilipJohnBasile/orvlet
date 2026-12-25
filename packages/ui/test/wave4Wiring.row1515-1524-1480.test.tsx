import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { MessagingChannelsCommand, MessagingChannelsHandoffState } from "@orvlet/shared";
import type { TrackedRevisionInput } from "@orvlet/shared/docx-tracked-revisions";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import {
  EngineLanPasskeySection,
  passkeyBase64UrlFromBytes,
  passkeyBytesFromBase64Url,
  passkeyCreationOptions,
  passkeyRequestOptions,
} from "../src/settings/model-library/EngineLanPasskeySection.row1515.js";
import { MessagingHandoffPanel } from "../src/settings/MessagingHandoffPanel.row1524.js";
import { TrackedRevisionExportButton } from "../src/documents/TrackedRevisionExportButton.row1480.js";
import { trackedRevisionsFromInput } from "../src/ToolCallBlocks/renderers/create-document.js";

const container = () => testDom.window.document.getElementById("root")!;
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 5)));

test("row 1515: passkey base64url conversion round-trips and options carry buffers", () => {
  const bytes = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255]);
  assert.deepEqual(passkeyBytesFromBase64Url(passkeyBase64UrlFromBytes(bytes)), bytes);
  const creation = passkeyCreationOptions({
    challenge: passkeyBase64UrlFromBytes(bytes),
    rp: { id: "localhost", name: "Orvlet" },
    user: { id: passkeyBase64UrlFromBytes(bytes), name: "local-profile", displayName: "This Mac" },
    pubKeyCredParams: [{ type: "public-key", alg: -7 }],
    timeout: 300_000,
    attestation: "none",
    excludeCredentials: [{ type: "public-key", id: passkeyBase64UrlFromBytes(bytes) }],
  });
  assert.equal(new Uint8Array(creation.challenge as ArrayBuffer).length, bytes.length);
  const request = passkeyRequestOptions({
    challenge: passkeyBase64UrlFromBytes(bytes),
    rpId: "localhost",
    timeout: 300_000,
    allowCredentials: [{ type: "public-key", id: passkeyBase64UrlFromBytes(bytes) }],
  });
  assert.equal(request.rpId, "localhost");
});

test("row 1515: the passkey section routes toggle, revoke and recovery through the settings service", async () => {
  const calls: string[] = [];
  const sessions: string[] = [];
  const services = {
    providerSettingsService: {
      async setOrvletEngineLanPasskeyEnabled(enabled: boolean) {
        calls.push(`enabled:${enabled}`);
        return null;
      },
      async revokeOrvletEngineLanPasskeyCredential(id: string) {
        calls.push(`revoke-credential:${id}`);
        return null;
      },
      async generateOrvletEngineLanPasskeyRecoveryCode() {
        calls.push("generate");
        return "orvlet-recovery-test";
      },
      async redeemOrvletEngineLanPasskeyRecoveryCode(code: string) {
        calls.push(`redeem:${code}`);
        return {
          sessionToken: "orvlet-passkey-session-test",
          session: { id: "s1", credentialId: null, createdAt: 1, expiresAt: 2, revokedAt: null, viaRecoveryCode: true },
        };
      },
    },
  } as unknown as IServiceAccessor;
  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={services}>
          <EngineLanPasskeySection
            passkey={{
              enabled: false,
              credentials: [{ id: "cred-1", label: "Touch ID", createdAt: 1, revokedAt: null, signCount: 3 }],
              sessions: [],
            }}
            onSession={(token) => sessions.push(token)}
            onChanged={() => calls.push("changed")}
          />
        </ServiceProvider>,
      ),
    );
    await settle();
    assert.match(container().textContent ?? "", /Touch ID/u);

    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="engine-lan-passkey-revoke-credential"]')?.click());
    await settle();
    assert.ok(calls.includes("revoke-credential:cred-1"));

    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="engine-lan-passkey-recovery-generate"]')?.click());
    await settle();
    assert.match(container().textContent ?? "", /orvlet-recovery-test/u);

    const input = container().querySelector<HTMLInputElement>('[data-testid="engine-lan-passkey-recovery-input"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "orvlet-recovery-test");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => container().querySelector<HTMLButtonElement>('[data-testid="engine-lan-passkey-recovery-redeem"]')?.click());
    await settle();
    assert.deepEqual(sessions, ["orvlet-passkey-session-test"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("row 1524: the handoff panel lists enrollments and awaiting handoffs, and needs a destination before sending", async () => {
  const commands: MessagingChannelsCommand[] = [];
  const handoff: MessagingChannelsHandoffState = {
    enrollments: [
      {
        id: "enr-1",
        channelId: "chan-1",
        chatId: "88",
        role: "human-destination",
        taskId: "task-1",
        workspace: "/work/app",
        contextPermission: "reviewed-only",
        enrolledAt: 1,
        revokedAt: null,
      },
    ],
    handoffs: [
      { id: "ho-1", taskId: "task-1", destinationEnrollmentId: "enr-1", status: "awaiting-acknowledgment", createdAt: 1, deliveredAt: 2, acknowledgedAt: null },
    ],
    outcomes: [],
    refusals: [],
  };
  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(
        <MessagingHandoffPanel
          handoff={handoff}
          busy={false}
          run={async (command) => {
            commands.push(command);
            return true;
          }}
        />,
      ),
    );
    await settle();
    assert.match(container().textContent ?? "", /human-destination/u);
    assert.match(container().textContent ?? "", /awaiting acknowledgment/u);
    const send = container().querySelector<HTMLButtonElement>('[data-testid="settings-messaging-channels-handoff-send"]')!;
    assert.equal(send.disabled, true, "no destination chosen yet, so nothing can be sent");
    assert.equal(commands.length, 0);
  } finally {
    await act(async () => root.unmount());
  }
});

const revisionInput: TrackedRevisionInput = {
  author: "Orvlet",
  date: "2026-10-18T00:00:00Z",
  paragraphs: [{ segments: [{ kind: "keep", text: "Hello " }, { kind: "insert", text: "world" }] }],
};

test("row 1480: trackedRevisionsFromInput accepts only schema-valid revision data", () => {
  assert.deepEqual(trackedRevisionsFromInput({ trackedRevisions: revisionInput }), revisionInput);
  assert.equal(trackedRevisionsFromInput({ trackedRevisions: { author: "" } }), null);
  assert.equal(trackedRevisionsFromInput({}), null);
  assert.equal(trackedRevisionsFromInput(null), null);
});

test("row 1480: the export button invokes the platform once with the given input", async () => {
  const calls: Array<{ input: TrackedRevisionInput; fileName: string }> = [];
  const platform = {
    exportTrackedRevisionDocx: async (input: TrackedRevisionInput, fileName: string) => {
      calls.push({ input, fileName });
      return { ok: true as const, export: { outputPath: "/exports/Draft.docx", bytes: 42, acceptAllText: ["Hello world"], rejectAllText: ["Hello "] } };
    },
  };
  const root = createRoot(container());
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform as never}>
          <TrackedRevisionExportButton input={revisionInput} fileName="Draft.docx" />
        </PlatformProvider>,
      ),
    );
    await settle();
    const button = container().querySelector<HTMLButtonElement>('[data-testid="export-tracked-revision-docx"]')!;
    assert.ok(button);
    await act(async () => button.click());
    await settle();
    assert.deepEqual(calls, [{ input: revisionInput, fileName: "Draft.docx" }]);
  } finally {
    await act(async () => root.unmount());
  }
});
