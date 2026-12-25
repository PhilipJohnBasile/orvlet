// A pairing session of one channel (specs/messaging-channels.md, "Allowed senders and pairing"):
// open for 10 minutes, one code per unknown sender (at most 10), single use, and ended by 5 wrong
// codes. Pure apart from the injected clock and random source.
import { randomInt } from "node:crypto";
import { normalizeCode } from "./channelInbound.js";

/** The remote-control alphabet without look-alike characters. */
export const PAIRING_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PAIRING_DURATION_MS = 10 * 60_000;
export const PAIRING_MAX_CODES = 10;
export const PAIRING_MAX_WRONG_CODES = 5;

export interface PairingCandidate {
  senderId: string;
  label: string;
  chatId: string;
  code: string;
}

export type PairingIssue =
  | { kind: "issued"; code: string; display: string }
  | { kind: "already" }
  | { kind: "full" }
  | { kind: "closed" };

export type PairingConfirmation =
  | { kind: "paired"; candidate: PairingCandidate }
  | { kind: "wrong"; ended: boolean }
  | { kind: "closed" };

export function formatPairingCode(code: string): string {
  return `${code.slice(0, 3)}-${code.slice(3)}`;
}

export class PairingSession {
  readonly expiresAt: number;
  private readonly candidates = new Map<string, PairingCandidate>();
  private wrong = 0;
  private ended = false;

  constructor(
    private readonly now: () => number,
    private readonly pick: (max: number) => number = (max) => randomInt(max),
  ) {
    this.expiresAt = now() + PAIRING_DURATION_MS;
  }

  get open(): boolean {
    return !this.ended && this.now() < this.expiresAt;
  }

  get codesIssued(): number {
    return this.candidates.size;
  }

  get wrongCodes(): number {
    return this.wrong;
  }

  end(): void {
    this.ended = true;
  }

  issue(senderId: string, label: string, chatId: string): PairingIssue {
    if (!this.open) return { kind: "closed" };
    if (this.candidates.has(senderId)) return { kind: "already" };
    if (this.candidates.size >= PAIRING_MAX_CODES) return { kind: "full" };
    const taken = new Set([...this.candidates.values()].map((candidate) => candidate.code));
    let code = "";
    do {
      code = "";
      for (let index = 0; index < 6; index += 1) code += PAIRING_ALPHABET[this.pick(PAIRING_ALPHABET.length)];
    } while (taken.has(code));
    this.candidates.set(senderId, { senderId, label, chatId, code });
    return { kind: "issued", code, display: formatPairingCode(code) };
  }

  confirm(input: string): PairingConfirmation {
    if (!this.open) return { kind: "closed" };
    const code = normalizeCode(input);
    const candidate = [...this.candidates.values()].find((entry) => entry.code === code);
    if (candidate) {
      this.ended = true;
      return { kind: "paired", candidate };
    }
    this.wrong += 1;
    if (this.wrong >= PAIRING_MAX_WRONG_CODES) this.ended = true;
    return { kind: "wrong", ended: this.ended };
  }
}
