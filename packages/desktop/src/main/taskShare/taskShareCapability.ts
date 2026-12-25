// The unguessable, revocable capability of one read-only task link
// (specs/task-share-read-only-link-row3152.md). Main keeps the capability in memory for the owner sheet and compares its hash in
// constant time; the token itself never reaches a log, a file or a saved share.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** 256 random bits, base64url: 43 characters, safe in a path segment. */
export function createTaskShareCapability(): string {
  return randomBytes(32).toString("base64url");
}

export function taskShareCapabilityHash(capability: string): string {
  return createHash("sha256").update(capability, "utf8").digest("hex");
}

/** Constant-time comparison of the presented capability with the stored hash. */
export function taskShareCapabilityMatches(capability: string, expectedHash: string): boolean {
  if (typeof capability !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(capability)) return false;
  const actual = Buffer.from(taskShareCapabilityHash(capability), "hex");
  const expected = Buffer.from(expectedHash, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** The capability path of a listener on this port. */
export function taskShareUrl(port: number, capability: string): string {
  return `http://127.0.0.1:${port}/s/${capability}`;
}
