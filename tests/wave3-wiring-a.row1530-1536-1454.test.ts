// Run with: pnpm exec tsx --test tests/wave3-wiring-a.row1530-1536-1454.test.ts
// Wired-path proof for rows 1530 (age band), 1536 (SIP) and 1454 (motion): every behavior below
// goes through createSystemService — the Host surface the Settings UI calls — not the shared
// modules directly. Fully offline: temporary homes and loopback fixture strings only.
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { parseBvh } from "../packages/shared/src/motion-generation.ts";
import { parseSipMessage } from "../packages/shared/src/sip-call-control.ts";
import { signSipEvent } from "../packages/shared/src/sip-call-control-node.ts";
import { createSystemService } from "../packages/services/src/system/systemService.ts";

async function tempHome(t: test.TestContext): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-wiring-a-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

// Row 1530: declare → correct → gate → delete through the system service, in a temporary home.
test("age band: declare/correct/gate/delete work through the system service and persist across service instances", async (t) => {
  const home = await tempHome(t);
  const env = { HOME: home };
  const service = createSystemService({ env });

  const unset = await service.getAgeBand!();
  assert.equal(unset.state, "unset");
  assert.equal(unset.bandLabel, "Not set");
  assert.equal(unset.statusCopy, "self-declared, not verified");
  assert.equal((await service.getAgeGate!("16-17")).decision, "unset", "no declaration is the named unset state, never inferred");

  const declared = await service.declareAgeBand!("13-15");
  assert.equal(declared.state, "declared");
  assert.equal(declared.bandLabel, "13 to 15");
  assert.equal(declared.statusCopy, "self-declared, not verified");
  assert.ok(declared.uncertaintyCopy.length > 0);
  assert.equal((await service.getAgeGate!("16-17")).decision, "blocked");

  // Correction replaces the declaration; a fresh service instance (restart) reads the same file.
  const corrected = await service.declareAgeBand!("18-or-over");
  assert.equal(corrected.band, "18-or-over");
  const restarted = createSystemService({ env });
  assert.equal((await restarted.getAgeBand!()).band, "18-or-over", "persists across restart (new instance, same home)");
  const gate = await restarted.getAgeGate!("16-17");
  assert.equal(gate.decision, "allowed");
  assert.ok(gate.reason.includes("self-declared, not verified"));

  const removed = await restarted.removeAgeBand!();
  assert.equal(removed.state, "unset");
  assert.equal((await restarted.getAgeGate!("16-17")).decision, "unset", "deletion removes the derived gating effect");
});

// Row 1536: signed fixture messages ingested through the Host adapter surface.
const SECRET = "wiring-fixture-secret";
const CALL = "call-wiring@loopback.invalid";

function sipMessage(firstLine: string, cseq: string, extra = "", body = ""): { message: string; signature: string } {
  const message = `${firstLine}\r\nCall-ID: ${CALL}\r\nCSeq: ${cseq}\r\nFrom: <sip:caller@loopback.invalid>\r\n${extra}Content-Length: ${body.length}\r\n\r\n${body}`;
  return { message, signature: signSipEvent(parseSipMessage(message), SECRET) };
}

test("SIP: fixture INVITE/ring/accept/hangup through the system service yields the exact visible label sequence", async (t) => {
  const service = createSystemService({ env: { HOME: await tempHome(t) }, sipSharedSecret: SECRET });
  const sequence: string[] = [(await service.getSipCallState!()).label];
  sequence.push((await service.ingestSipMessage!(sipMessage("INVITE sip:orvlet@loopback.invalid SIP/2.0", "1 INVITE"))).label);
  sequence.push((await service.ingestSipMessage!(sipMessage("SIP/2.0 180 Ringing", "1 INVITE"))).label);
  sequence.push((await service.sipLocalDecision!({ decision: "accept" })).label);
  sequence.push((await service.sipLocalDecision!({ decision: "hang-up" })).label);
  assert.deepEqual(sequence, ["No call", "Incoming call ringing", "Incoming call ringing", "In call", "Call ended"]);
  assert.equal((await service.getSipCallState!()).callId, CALL);
});

test("SIP: forged and duplicate events are refused, revocation ends admission, ack is never 'Transferred'", async (t) => {
  const service = createSystemService({ env: { HOME: await tempHome(t) }, sipSharedSecret: SECRET });
  const invite = sipMessage("INVITE sip:orvlet@loopback.invalid SIP/2.0", "1 INVITE");
  const forged = await service.ingestSipMessage!({ message: invite.message, signature: "0".repeat(64) });
  assert.equal(forged.accepted, false);
  assert.equal(forged.refusal, "unsigned-or-forged");
  assert.equal((await service.ingestSipMessage!(invite)).accepted, true);
  const duplicate = await service.ingestSipMessage!(invite);
  assert.equal(duplicate.refusal, "duplicate");

  await service.sipLocalDecision!({ decision: "accept" });
  await service.ingestSipMessage!(sipMessage("REFER sip:orvlet@loopback.invalid SIP/2.0", "2 REFER", "Refer-To: <sip:desk@loopback.invalid>\r\n"));
  assert.equal((await service.sipLocalDecision!({ decision: "approve-transfer", transferTarget: "<sip:desk@loopback.invalid>" })).accepted, true);
  const ack = await service.ingestSipMessage!(sipMessage("SIP/2.0 202 Accepted", "2 REFER"));
  assert.equal(ack.state, "transfer-acknowledged");
  assert.equal(ack.label, "Transfer requested — not yet handed off");
  const failed = await service.ingestSipMessage!(sipMessage("NOTIFY sip:orvlet@loopback.invalid SIP/2.0", "3 NOTIFY", "", "SIP/2.0 603 Decline"));
  assert.equal(failed.state, "in-call", "failed transfer returns to in-call");
  assert.notEqual(failed.label, "Transferred");

  await service.sipLocalDecision!({ decision: "revoke" });
  const afterRevoke = await service.ingestSipMessage!(sipMessage("BYE sip:orvlet@loopback.invalid SIP/2.0", "9 BYE"));
  assert.equal(afterRevoke.refusal, "revoked");
});

test("SIP: with no secret configured on the Host, every event is refused as unsigned-or-forged", async (t) => {
  const service = createSystemService({ env: { HOME: await tempHome(t) } });
  assert.equal((await service.getSipCallState!()).configured, false);
  const invite = sipMessage("INVITE sip:orvlet@loopback.invalid SIP/2.0", "1 INVITE");
  assert.equal((await service.ingestSipMessage!(invite)).refusal, "unsigned-or-forged");
});

// Row 1454: fixture manifest placed in a temporary home, generated through the system service.
test("motion: fixture-model run through the system service produces BVH that parses back; no model means no generation", async (t) => {
  const home = await tempHome(t);
  const env = { HOME: home };
  const service = createSystemService({ env });

  const missing = await service.getMotionGenerationAvailability!();
  assert.equal(missing.state, "missing-model");
  assert.equal(missing.canGenerate, false);
  assert.ok(missing.message.includes("motion-model.json"), "the missing manifest is named");
  await assert.rejects(() => service.generateMotionBvh!({ prompt: "waving", durationSeconds: 1 }), /motion-model\.json/);

  const manifestPath = join(home, ".orvlet", "motion", "motion-model.json");
  await mkdir(dirname(manifestPath), { recursive: true });
  await copyFile(new URL("./fixtures/motion-fixture-model.row1454.json", import.meta.url), manifestPath);

  const ready = await service.getMotionGenerationAvailability!();
  assert.equal(ready.state, "ready");
  const generated = await service.generateMotionBvh!({ prompt: "a person waving", durationSeconds: 2 });
  assert.equal(generated.jointCount, 7);
  assert.equal(generated.frameCount, 60);
  const parsed = parseBvh(generated.bvh);
  assert.equal(parsed.jointNames.length, 7, "skeleton joint count parses back");
  assert.equal(parsed.frameCount, 60, "frame count parses back");
  assert.ok(Math.abs(parsed.durationSeconds - 2) < 1e-6, "duration parses back");
});
