// Row 1536 transport: the Host's SIP connector, driven through the system service, against the
// loopback SIP user-agent fixture over real UDP and TCP sockets on 127.0.0.1
// (specs/sip-call-control-row1536.md, "Transport" and "Verification").
// Run with: pnpm exec tsx --test tests/sip-connector.row1536.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSystemService } from "../packages/services/src/system/systemService.ts";
import { header, headerParam, randomToken } from "../packages/services/src/system/sipWire.ts";
import { farEndRequest, SipFixtureServer } from "./support/sipFixtureServer.ts";

const PASSWORD = `pw-${randomToken(6)}`;
const SDP_OFFER = "v=0\r\no=caller 1 1 IN IP4 127.0.0.1\r\ns=-\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 40000 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n";
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));

async function setup(t: test.TestContext, transport: "udp" | "tcp") {
  const home = await mkdtemp(join(tmpdir(), "orvlet-sip-"));
  const fixture = new SipFixtureServer(transport, PASSWORD);
  await fixture.start();
  const service = createSystemService({ env: { HOME: home } });
  t.after(async () => {
    await service.disconnectSip!().catch(() => undefined);
    await fixture.stop();
    await rm(home, { recursive: true, force: true });
  });
  const view = await service.connectSip!({ server: "127.0.0.1", port: fixture.port, transport, username: "orvlet", password: PASSWORD, t1Ms: 100 });
  return { fixture, service, view };
}

function call(fixture: SipFixtureServer, transport: "udp" | "tcp") {
  const callId = `${randomToken(8)}@loopback.test`;
  const fromTag = randomToken(4);
  let cseq = 1;
  const base = () => ({ contactUser: fixture.contact!.user, contactPort: fixture.contact!.port, transport, callId, fromTag, serverPort: fixture.port });
  return {
    callId,
    fromTag,
    invite(branch = `z9hG4bK${randomToken(6)}`) {
      return farEndRequest({ ...base(), method: "INVITE", cseq: 1, branch, body: SDP_OFFER });
    },
    next(method: string, toTag?: string, extra: Array<[string, string]> = [], body?: string) {
      cseq += 1;
      return farEndRequest({ ...base(), method, cseq: method === "ACK" ? 1 : cseq, ...(toTag ? { toTag } : {}), extra, ...(body ? { body } : {}) });
    },
  };
}

for (const transport of ["udp", "tcp"] as const) {
  test(`${transport}: digest registration, ringing, dedupe, forged refusal, accept, failed and completed transfers, transferor BYE`, { timeout: 60_000 }, async (t) => {
    const { fixture, service, view } = await setup(t, transport);
    assert.equal(view.connection.phase, "registered", view.connection.error);
    const registers = fixture.received.filter((entry) => entry.message.method === "REGISTER");
    assert.equal(registers.length, 2, "challenged once, then authenticated");
    assert.match(header(registers[1]!.message, "authorization") ?? "", /^Digest .*qop=auth/u);
    assert.ok(fixture.contact?.user.startsWith("orvlet-"), "the contact carries the random token");

    // A request without the contact token is refused and changes nothing.
    const forged = call(fixture, transport);
    const forgedInvite = forged.invite().replace(`sip:${fixture.contact!.user}@`, "sip:orvlet@");
    await fixture.sendRaw(forgedInvite);
    await fixture.waitFor((entry) => entry.message.status === 403 && header(entry.message, "call-id") === forged.callId);
    assert.equal((await service.getSipCallState!()).state, "idle");
    if (transport === "udp") {
      // The right token from another source address/port is refused too.
      await fixture.sendRaw(forged.invite(), { otherSocket: true });
      await settle();
      assert.equal((await service.getSipCallState!()).state, "idle");
    }

    const first = call(fixture, transport);
    const branch = `z9hG4bK${randomToken(6)}`;
    await fixture.sendRaw(first.invite(branch));
    const ringing = await fixture.waitFor((entry) => entry.message.status === 180 && header(entry.message, "call-id") === first.callId);
    const toTag = headerParam(header(ringing.message, "to"), "tag")!;
    assert.ok(toTag);
    assert.equal((await service.getSipCallState!()).label, "Incoming call ringing");
    // A retransmitted INVITE is deduplicated: the state is unchanged and the last response is re-sent.
    const before180 = fixture.count((entry) => entry.message.status === 180 && header(entry.message, "call-id") === first.callId);
    await fixture.sendRaw(first.invite(branch));
    await settle();
    assert.ok(fixture.count((entry) => entry.message.status === 180 && header(entry.message, "call-id") === first.callId) > before180);
    const events = (await service.getSipCallState!()).connection.events;
    assert.ok(events.some((event) => event.summary === "INVITE" && event.refusal === "duplicate"));
    assert.ok(events.some((event) => event.summary === "INVITE" && event.refusal === "unsigned-or-forged"));

    // Accept puts a 200 OK with an SDP answer on the wire.
    assert.equal((await service.sipLocalDecision!({ decision: "accept" })).label, "In call");
    const ok = await fixture.waitFor((entry) => entry.message.status === 200 && header(entry.message, "cseq") === "1 INVITE" && header(entry.message, "call-id") === first.callId);
    assert.match(ok.message.body, /^v=0/u);
    await fixture.sendRaw(first.next("ACK", toTag));

    // An approved transfer sends REFER; the 202 is "requested, not handed off"; a failed NOTIFY returns to the call.
    const mark = fixture.received.length;
    const approve = await service.sipLocalDecision!({ decision: "approve-transfer", transferTarget: "sip:desk@loopback.test" });
    assert.equal(approve.label, "Transfer requested — not yet handed off");
    const refer = await fixture.waitFor((entry) => entry.message.method === "REFER", 5_000, mark);
    assert.equal(header(refer.message, "refer-to"), "<sip:desk@loopback.test>");
    assert.equal(header(refer.message, "call-id"), first.callId);
    await fixture.sendRaw(first.next("NOTIFY", toTag, [["event", "refer"], ["subscription-state", "active"]], "SIP/2.0 100 Trying\r\n"));
    await settle();
    assert.equal((await service.getSipCallState!()).state, "transfer-acknowledged", "a provisional NOTIFY changes nothing");
    await fixture.sendRaw(first.next("NOTIFY", toTag, [["event", "refer"], ["subscription-state", "terminated"]], "SIP/2.0 503 Service Unavailable\r\n"));
    await settle();
    assert.equal((await service.getSipCallState!()).label, "In call", "a failed transfer returns to the call");
    await service.sipLocalDecision!({ decision: "approve-transfer", transferTarget: "sip:desk@loopback.test" });
    await fixture.sendRaw(first.next("NOTIFY", toTag, [["event", "refer"], ["subscription-state", "terminated"]], "SIP/2.0 200 OK\r\n"));
    await settle();
    // The transferor leaves the call: Orvlet sends BYE, and "Transferred" becomes "Call ended".
    await fixture.waitFor((entry) => entry.message.method === "BYE" && header(entry.message, "call-id") === first.callId);
    await settle();
    const done = await service.getSipCallState!();
    assert.equal(done.label, "Call ended");
    const trail = done.connection.events.map((event) => `${event.summary}:${event.state}`);
    assert.ok(trail.includes("NOTIFY:transferred") && trail.includes("BYE after transfer:ended"), trail.join(", "));
    // A BYE for an unknown call is refused with 481.
    const stray = call(fixture, transport);
    await fixture.sendRaw(stray.next("BYE", "x"));
    await fixture.waitFor((entry) => entry.message.status === 481 && header(entry.message, "call-id") === stray.callId);
  });

  test(`${transport}: local hang-up sends BYE reliably, remote BYE, CANCEL ends a ringing call, revoke refuses, disconnect unregisters`, { timeout: 60_000 }, async (t) => {
    const { fixture, service } = await setup(t, transport);
    const second = call(fixture, transport);
    await fixture.sendRaw(second.invite());
    const ringing = await fixture.waitFor((entry) => entry.message.status === 180 && header(entry.message, "call-id") === second.callId);
    const toTag = headerParam(header(ringing.message, "to"), "tag")!;
    await service.sipLocalDecision!({ decision: "accept" });
    await fixture.waitFor((entry) => entry.message.status === 200 && header(entry.message, "call-id") === second.callId);
    await fixture.sendRaw(second.next("ACK", toTag));
    if (transport === "udp") fixture.dropNext = "BYE"; // the first BYE is lost; the connector retransmits it
    const hangUp = (await service.sipLocalDecision!({ decision: "hang-up" })) as { label: string; confirmed?: boolean };
    assert.equal(hangUp.label, "Call ended");
    assert.equal(hangUp.confirmed, true, "the far end answered the BYE");
    if (transport === "udp") assert.equal(fixture.dropNext, undefined, "the first BYE was dropped and a retransmission was answered");
    const bye = await fixture.waitFor((entry) => entry.message.method === "BYE" && header(entry.message, "call-id") === second.callId);
    assert.match(header(bye.message, "to") ?? "", new RegExp(`tag=${second.fromTag}`, "u"));

    // The far end hangs up an answered call; the BYE is admitted and answered.
    const remote = call(fixture, transport);
    await fixture.sendRaw(remote.invite());
    const remoteRinging = await fixture.waitFor((entry) => entry.message.status === 180 && header(entry.message, "call-id") === remote.callId);
    const remoteTag = headerParam(header(remoteRinging.message, "to"), "tag")!;
    await service.sipLocalDecision!({ decision: "accept" });
    await fixture.sendRaw(remote.next("ACK", remoteTag));
    await fixture.sendRaw(remote.next("BYE", remoteTag));
    await fixture.waitFor((entry) => entry.message.status === 200 && header(entry.message, "call-id") === remote.callId && (header(entry.message, "cseq") ?? "").endsWith("BYE"));
    assert.equal((await service.getSipCallState!()).label, "Call ended");

    const third = call(fixture, transport);
    const branch = `z9hG4bK${randomToken(6)}`;
    await fixture.sendRaw(third.invite(branch));
    await fixture.waitFor((entry) => entry.message.status === 180 && header(entry.message, "call-id") === third.callId);
    await fixture.sendRaw(farEndRequest({ method: "CANCEL", contactUser: fixture.contact!.user, contactPort: fixture.contact!.port, transport, callId: third.callId, cseq: 1, fromTag: third.fromTag, branch, serverPort: fixture.port }));
    await fixture.waitFor((entry) => entry.message.status === 487 && header(entry.message, "call-id") === third.callId);
    assert.equal((await service.getSipCallState!()).label, "Call ended");

    await service.sipLocalDecision!({ decision: "revoke" });
    const fourth = call(fixture, transport);
    await fixture.sendRaw(fourth.invite());
    await fixture.waitFor((entry) => entry.message.status === 403 && header(entry.message, "call-id") === fourth.callId);
    assert.equal((await service.getSipCallState!()).label, "Call ended", "a revoked Host admits nothing");

    const mark = fixture.received.length;
    assert.equal((await service.disconnectSip!()).connection.phase, "disconnected");
    const unregister = await fixture.waitFor((entry) => entry.message.method === "REGISTER" && header(entry.message, "expires") === "0", 5_000, mark);
    assert.ok(unregister);
  });
}

test("a wrong password fails the connection with a clear message and no registration", { timeout: 30_000 }, async (t) => {
  const fixture = new SipFixtureServer("udp", PASSWORD);
  await fixture.start();
  const home = await mkdtemp(join(tmpdir(), "orvlet-sip-"));
  const service = createSystemService({ env: { HOME: home } });
  t.after(async () => {
    await service.disconnectSip!().catch(() => undefined);
    await fixture.stop();
    await rm(home, { recursive: true, force: true });
  });
  const view = await service.connectSip!({ server: "127.0.0.1", port: fixture.port, transport: "udp", username: "orvlet", password: "wrong", t1Ms: 100 });
  assert.equal(view.connection.phase, "failed");
  assert.match(view.connection.error ?? "", /refused the credentials \(403/u);
  assert.equal(fixture.contact, undefined);
  await assert.rejects(service.connectSip!({ server: "bad host", port: 5060, transport: "udp", username: "u", password: "p" }), /SIP server host/u);
});
