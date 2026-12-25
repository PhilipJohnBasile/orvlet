// Settings → Voice → SIP calls (specs/sip-call-control-row1536.md, "Transport"): the account form
// while disconnected, the phase/error and recent admission results while connected.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/sipCallSettings.row1536.test.tsx
import assert from "node:assert/strict";
import test, { mock } from "node:test";
// The test runner compiles JSX with the classic runtime.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

let current: Record<string, unknown> = {};
mock.module(new URL("../src/hooks/useSipCall.ts", import.meta.url), {
  namedExports: { useSipCall: () => current },
});
const { SipCallSettingsGroup } = await import("../src/settings/SipCallSettingsGroup.js");

const base = { unavailable: false, notice: null, decide: async () => {}, connect: async () => {}, disconnect: async () => {}, refresh: async () => {}, canConnect: true };

test("disconnected: the account form is offered and the phase says not connected", () => {
  current = { ...base, view: { state: "idle", label: "No call", configured: false, connection: { phase: "disconnected", events: [] } } };
  const html = renderToStaticMarkup(<SipCallSettingsGroup />);
  for (const label of ["SIP server", "SIP port", "SIP transport", "SIP user name", "SIP password"]) assert.match(html, new RegExp(`aria-label="${label}"`, "u"));
  assert.match(html, />Connect</u);
  assert.match(html, /data-testid="settings-sip-connection-phase">Not connected/u);
  assert.match(html, /type="password"/u);
});

test("registered: Disconnect, the account and the last admission results are shown; a failure shows its error", () => {
  current = {
    ...base,
    view: {
      state: "ringing",
      label: "Incoming call ringing",
      callId: "abc@far",
      configured: false,
      connection: {
        phase: "registered",
        server: "127.0.0.1:5160",
        transport: "tcp",
        username: "orvlet",
        events: [
          { at: 1, summary: "INVITE", accepted: false, refusal: "unsigned-or-forged", state: "idle" },
          { at: 2, summary: "INVITE", accepted: true, state: "ringing" },
        ],
      },
    },
  };
  const html = renderToStaticMarkup(<SipCallSettingsGroup />);
  assert.match(html, />Disconnect</u);
  assert.match(html, /Registered<\/span> \(orvlet@127\.0\.0\.1:5160, TCP\)/u);
  assert.match(html, /INVITE: refused \(unsigned-or-forged\)/u);
  assert.match(html, /INVITE: admitted/u);
  assert.doesNotMatch(html, /No SIP shared secret/u, "the bridge-secret hint is not shown while an account is registered");
  current = { ...base, view: { state: "idle", label: "No call", configured: false, connection: { phase: "failed", error: "The SIP server refused the credentials (401 Unauthorized).", events: [] } } };
  assert.match(renderToStaticMarkup(<SipCallSettingsGroup />), /refused the credentials \(401 Unauthorized\)/u);
});
