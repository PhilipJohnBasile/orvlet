// SIP event authentication (specs/sip-call-control-row1536.md): HMAC-SHA256 over the canonical
// event with the user-configured shared secret, compared in constant time. The secret is supplied
// by the user's own SIP configuration; there is no default and it is never logged here.
import { createHmac, timingSafeEqual } from "node:crypto";
import { canonicalSipEvent, type SipCallEvent } from "./sip-call-control.js";

export function signSipEvent(event: SipCallEvent, secret: string): string {
  if (!secret) throw new Error("A SIP shared secret is required to sign events.");
  return createHmac("sha256", secret).update(canonicalSipEvent(event), "utf8").digest("hex");
}

export function verifySipEvent(event: SipCallEvent, signature: string, secret: string): boolean {
  if (!secret || !/^[0-9a-f]{64}$/u.test(signature)) return false;
  const expected = Buffer.from(signSipEvent(event, secret), "hex");
  const actual = Buffer.from(signature, "hex");
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
