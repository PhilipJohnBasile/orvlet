// Run with: pnpm exec tsx --test packages/server/test/webConnectionTurnOrigin.row3453.test.ts
// Row 3453 (specs/dec-2026-audit-council-upgrades.md, "The web connection"): until the owner rules
// whether a person on the web connection counts as present, every conversation command from a public
// web connection reaches the agent marked `turnOrigin: "remote-bridge"` (Ask before changes and the
// push/merge/tag lock for any turn or workflow run it starts); no command is refused for it. A
// verified OrvletMac loopback session is the person at their own Mac and is not marked; a session
// that fails any part of that verification is public web. The real admission wrapper is used; the
// agent channel is a recorder.
import assert from "node:assert/strict";
import test from "node:test";
import type { IServerChannel } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import {
  ORVLET_LITE_SESSION_COOKIE_NAME,
  webRpcAdmission,
  type OrvletMacLoopbackSessionVerificationInput,
} from "../src/webRpcAdmission.js";

const loopback = (overrides: Partial<OrvletMacLoopbackSessionVerificationInput> = {}): OrvletMacLoopbackSessionVerificationInput => ({
  nativeMacHostEnabled: true,
  listenHost: "127.0.0.1",
  listenPort: 45123,
  origin: "http://127.0.0.1:45123",
  host: "127.0.0.1:45123",
  hasVerifiedHttpOnlySessionCookie: true,
  cookieHeader: `${ORVLET_LITE_SESSION_COOKIE_NAME}=verified-session-cookie-hmac`,
  expectedSessionCookieValue: "verified-session-cookie-hmac",
  ...overrides,
});

function agentChannel(session?: OrvletMacLoopbackSessionVerificationInput) {
  const calls: unknown[] = [];
  const channels = new Map<string, IServerChannel>();
  const admission = webRpcAdmission({ registerChannel: (name, channel) => channels.set(name, channel) }, session ? { session } : undefined);
  admission.registerChannel(ServiceChannels.OrvletAgent, {
    listen: () => ({ dispose: () => {} }) as never,
    call: async <T>(_ctx: string, _method: string, args?: unknown) => {
      calls.push(args);
      return { status: "accepted" } as T;
    },
  });
  return { agent: channels.get(ServiceChannels.OrvletAgent)!, calls };
}

const envelope = (type: string, payload: Record<string, unknown>) => ({
  commandId: "cmd-1", clientId: "web", sessionId: type === "createSession" ? null : "sess-1", type, payload, issuedAt: 1,
});

for (const [type, payload] of [
  ["sendText", { text: "Deploy it" }],
  ["createSession", { workspaceId: "/w", firstInput: { text: "Start" } }],
  ["sendGoalCommand", { text: "Ship the release" }],
  ["retryTurn", { target: { rowId: "r1" } }],
  ["resumeGoal", {}],
] as const) {
  test(`a web ${type} reaches the agent as a remote-bridge command`, async () => {
    const { agent, calls } = agentChannel();
    await agent.call("", "sendConversationCommandV4", [{ workspaceKey: "/w", envelope: envelope(type, payload) }]);
    const sent = (calls[0] as Array<{ envelope: { turnOrigin?: string; payload: unknown } }>)[0]!;
    assert.equal(sent.envelope.turnOrigin, "remote-bridge");
    assert.deepEqual(sent.envelope.payload, payload, "the payload itself is unchanged");
  });
}

for (const [type, payload] of [
  ["resumeInterruptedTurn", { anchorMessageId: "m1" }],
  ["startSavedWorkflow", { name: "release" }],
  ["resumeWorkflowRun", { workId: "run-1" }],
  ["amendWorkflowRunSettings", { workId: "run-1", maxConcurrency: 2 }],
] as const) {
  test(`a web ${type} is not refused and reaches the agent as a remote-bridge command`, async () => {
    const { agent, calls } = agentChannel();
    await agent.call("", "sendConversationCommandV4", [{ workspaceKey: "/w", envelope: envelope(type, payload) }]);
    const sent = (calls[0] as Array<{ envelope: { turnOrigin?: string } }>)[0]!;
    assert.equal(sent.envelope.turnOrigin, "remote-bridge");
  });
}

const sentOrigin = async (session: OrvletMacLoopbackSessionVerificationInput | undefined, claimed?: string) => {
  const { agent, calls } = agentChannel(session);
  const sent = envelope("sendText", { text: "Deploy it" });
  await agent.call("", "sendConversationCommandV4", [{ workspaceKey: "/w", envelope: claimed === undefined ? sent : { ...sent, turnOrigin: claimed } }]);
  return (calls[0] as Array<{ envelope: { turnOrigin?: string } }>)[0]!.envelope.turnOrigin;
};

test("a verified OrvletMac loopback session is the person at their Mac: its turns stay interactive", async () => {
  assert.equal(await sentOrigin(loopback()), undefined, "not marked");
  assert.equal(await sentOrigin(loopback(), "remote-bridge"), "remote-bridge", "a stricter origin it sends itself is kept");
});

test("a public web session cannot claim the loopback profile or an interactive origin", async () => {
  for (const [label, session] of [
    ["no session", undefined],
    ["native Mac host not enabled", loopback({ nativeMacHostEnabled: false })],
    ["listener not on loopback", loopback({ listenHost: "0.0.0.0" })],
    ["another origin", loopback({ origin: "https://attacker.example" })],
    ["origin with credentials", loopback({ origin: "http://user@127.0.0.1:45123" })],
    ["origin on another port", loopback({ origin: "http://127.0.0.1:45124", host: "127.0.0.1:45124" })],
    ["host header mismatch", loopback({ host: "attacker.example" })],
    ["no verified session cookie", loopback({ hasVerifiedHttpOnlySessionCookie: false })],
    ["wrong session cookie", loopback({ cookieHeader: `${ORVLET_LITE_SESSION_COOKIE_NAME}=guess` })],
  ] as const) {
    assert.equal(await sentOrigin(session), "remote-bridge", label);
    assert.equal(await sentOrigin(session, "human-interactive"), "remote-bridge", `${label}: a claimed origin is overwritten`);
  }
});
