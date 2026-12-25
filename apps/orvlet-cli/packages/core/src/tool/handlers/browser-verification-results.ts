import type { BrowserVerificationReceipt } from "@orvlet/contracts/browser-control";

const collectors = new WeakMap<object, BrowserVerificationCollector>();
const MAX_CHECKS_PER_CELL = 20;

/** One active Host tool context owns its trusted transport receipts. */
export class BrowserVerificationCollector {
  private readonly checks: BrowserVerificationReceipt[] = [];
  private overflow = false;
  private closed = false;
  private readonly identities = new Set<string>();

  constructor(private readonly sessionId: string, private readonly turnId: string) {}

  record(receipt: BrowserVerificationReceipt): void {
    if (this.closed || receipt.sessionId !== this.sessionId || receipt.turnId !== this.turnId ||
      this.identities.has(receipt.verificationId)) return;
    if (this.checks.length >= MAX_CHECKS_PER_CELL) {
      this.overflow = true;
      return;
    }
    this.identities.add(receipt.verificationId);
    this.checks.push(Object.freeze(structuredClone(receipt)));
  }

  close(): void {
    this.closed = true;
  }

  /** Always replace reserved keys, including when agent code forged an empty-cell receipt. */
  metadata(untrusted: Record<string, unknown> | undefined): Record<string, unknown> {
    return {
      ...untrusted,
      "orvlet/browserVerifications": this.checks.map((check) => ({ ...check })),
      "orvlet/browserVerificationOverflow": this.overflow,
    };
  }
}

export function startBrowserVerificationCollection(context: object, sessionId: string, turnId: string): BrowserVerificationCollector {
  const collector = new BrowserVerificationCollector(sessionId, turnId);
  collectors.set(context, collector);
  return collector;
}

export function recordBrowserVerification(context: object, receipt: BrowserVerificationReceipt | undefined): void {
  if (receipt) collectors.get(context)?.record(receipt);
}

export function finishBrowserVerificationCollection(context: object): void {
  collectors.get(context)?.close();
  collectors.delete(context);
}
