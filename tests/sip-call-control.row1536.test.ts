// Run with: pnpm exec tsx --test tests/sip-call-control.row1536.test.ts
// Row 1536 (specs/sip-call-control-row1536.md): the SIP call-control state machine against a
// loopback user-agent fixture (plain SIP text messages, HMAC-signed like the Local Host adapter).
import assert from "node:assert/strict";
import test from "node:test";
import { SipCallController, parseSipMessage } from "../packages/shared/src/sip-call-control.ts";
import { signSipEvent, verifySipEvent } from "../packages/shared/src/sip-call-control-node.ts";

const SECRET = "fixture-secret-do-not-ship";
const CALL = "call-1536@loopback.invalid";

function sip(firstLine: string, cseq: string, extra = "", body = ""): string {
  return `${firstLine}\r\nCall-ID: ${CALL}\r\nCSeq: ${cseq}\r\nFrom: <sip:caller@loopback.invalid>\r\n${extra}Content-Length: ${body.length}\r\n\r\n${body}`;
}

function feed(controller: SipCallController, message: string, secret = SECRET) {
  const event = parseSipMessage(message);
  return { event, result: controller.applyEvent(event, verifySipEvent(event, signSipEvent(event, secret), SECRET)) };
}

const INVITE = () => sip("INVITE sip:orvlet@loopback.invalid SIP/2.0", "1 INVITE");
const BYE = () => sip("BYE sip:orvlet@loopback.invalid SIP/2.0", "9 BYE");

function ringingCall(): SipCallController {
  const controller = new SipCallController();
  feed(controller, INVITE());
  return controller;
}

function inCall(): SipCallController {
  const controller = ringingCall();
  controller.acceptCall();
  return controller;
}

test("fixture INVITE/ring/accept/hangup produces the exact visible state sequence", () => {
  const controller = new SipCallController();
  const sequence: string[] = [controller.label];
  sequence.push(feed(controller, INVITE()).result.label);
  sequence.push(feed(controller, sip("SIP/2.0 180 Ringing", "1 INVITE")).result.label);
  sequence.push(controller.acceptCall().label);
  sequence.push(feed(controller, BYE()).result.label);
  assert.deepEqual(sequence, ["No call", "Incoming call ringing", "Incoming call ringing", "In call", "Call ended"]);
  assert.equal(controller.callId, CALL);
});

test("local hang-up and reject are reliable terminations from their states only", () => {
  assert.equal(ringingCall().rejectCall().state, "ended");
  assert.equal(inCall().hangUp().state, "ended");
  const idle = new SipCallController();
  assert.equal(idle.hangUp().accepted, false);
  assert.equal(idle.acceptCall().accepted, false);
});

test("an approved, acknowledged transfer is never shown as a completed handoff until it completes", () => {
  const controller = inCall();
  const refer = feed(controller, sip("REFER sip:orvlet@loopback.invalid SIP/2.0", "2 REFER", "Refer-To: <sip:desk@loopback.invalid>\r\n"));
  assert.equal(refer.result.state, "in-call", "a request alone moves nothing");
  assert.ok(refer.result.notice?.includes("needs your approval"));
  // Acknowledgment before approval is refused.
  const earlyAck = feed(controller, sip("SIP/2.0 202 Accepted", "2 REFER"));
  assert.equal(earlyAck.result.accepted, false);
  assert.equal(controller.approveTransfer("<sip:other@loopback.invalid>").accepted, false, "target must match the request");
  assert.equal(controller.approveTransfer("<sip:desk@loopback.invalid>").accepted, true);
  const ack = feed(controller, sip("SIP/2.0 202 Accepted", "3 REFER"));
  assert.equal(ack.result.state, "transfer-acknowledged");
  assert.equal(ack.result.label, "Transfer requested — not yet handed off");
  const done = feed(controller, sip("NOTIFY sip:orvlet@loopback.invalid SIP/2.0", "4 NOTIFY", "", "SIP/2.0 200 OK"));
  assert.equal(done.result.state, "transferred");
  assert.equal(done.result.label, "Transferred");
});

test("a failed transfer returns to in-call with the failure visible, never 'Transferred'", () => {
  const controller = inCall();
  feed(controller, sip("REFER sip:orvlet@loopback.invalid SIP/2.0", "2 REFER", "Refer-To: <sip:desk@loopback.invalid>\r\n"));
  controller.approveTransfer("<sip:desk@loopback.invalid>");
  feed(controller, sip("SIP/2.0 202 Accepted", "2 REFER"));
  const failed = feed(controller, sip("NOTIFY sip:orvlet@loopback.invalid SIP/2.0", "3 NOTIFY", "", "SIP/2.0 603 Decline"));
  assert.equal(failed.result.state, "in-call");
  assert.ok(failed.result.notice?.includes("transfer failed"));
  assert.notEqual(controller.label, "Transferred");
});

test("duplicate and forged events are rejected without changing the visible state", () => {
  const controller = new SipCallController();
  const forged = feed(controller, INVITE(), "the-wrong-secret");
  assert.equal(forged.result.accepted, false);
  assert.equal(forged.result.refusal, "unsigned-or-forged");
  assert.equal(controller.state, "idle");
  assert.equal(feed(controller, INVITE()).result.accepted, true);
  const duplicate = feed(controller, INVITE());
  assert.equal(duplicate.result.accepted, false);
  assert.equal(duplicate.result.refusal, "duplicate");
  assert.equal(controller.state, "ringing");
});

test("revoked authorization ends admission; unknown and out-of-order events are refused by name", () => {
  const controller = ringingCall();
  const unknown = parseSipMessage(sip("BYE sip:x SIP/2.0", "5 BYE").replace(CALL, "other-call@loopback.invalid"));
  assert.equal(controller.applyEvent(unknown, verifySipEvent(unknown, signSipEvent(unknown, SECRET), SECRET)).refusal, "unknown-call");
  const outOfOrder = feed(controller, INVITE().replace("1 INVITE", "7 INVITE"));
  assert.equal(outOfOrder.result.refusal, "out-of-order", "a second INVITE mid-ring is not a new call");
  controller.revoke();
  const afterRevoke = feed(controller, BYE());
  assert.equal(afterRevoke.result.refusal, "revoked");
  assert.equal(controller.state, "ringing", "revocation refuses admission without rewriting visible state");
});
