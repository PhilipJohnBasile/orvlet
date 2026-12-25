import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { browserVerificationReceiptSchema, type BrowserVerificationReceipt } from "@orvlet/shared";

/** Native resource identity; never persisted and never supplied by a renderer. */
export interface BrowserVerificationResourceScope {
  windowId: number;
  guestId: number;
  guestGeneration: number;
  documentGeneration: number;
  capabilityGeneration: number;
}

/** A process-local capability signer, with no task/session state or receipt registry. */
export class BrowserVerificationAuthority {
  private readonly key = randomBytes(32);

  issue(
    receipt: BrowserVerificationReceipt,
    scope: BrowserVerificationResourceScope,
  ): BrowserVerificationReceipt {
    const parsed = browserVerificationReceiptSchema.parse(receipt);
    const { revealToken: _token, ...unsigned } = parsed;
    if (parsed.outcome === "stale" || parsed.outcome === "cancelled")
      return Object.freeze(unsigned);
    return Object.freeze({ ...unsigned, revealToken: this.sign(unsigned, scope) });
  }

  validate(receipt: BrowserVerificationReceipt, scope: BrowserVerificationResourceScope): boolean {
    const parsed = browserVerificationReceiptSchema.safeParse(receipt);
    if (!parsed.success || !parsed.data.revealToken) return false;
    if (parsed.data.outcome === "stale" || parsed.data.outcome === "cancelled") return false;
    const { revealToken, ...unsigned } = parsed.data;
    const expected = Buffer.from(this.sign(unsigned, scope));
    const actual = Buffer.from(revealToken);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  private sign(
    receipt: Omit<BrowserVerificationReceipt, "revealToken">,
    scope: BrowserVerificationResourceScope,
  ): string {
    // Explicit order keeps signatures independent of the IPC object's property order.
    return createHmac("sha256", this.key)
      .update(
        JSON.stringify([
          receipt.verificationId,
          receipt.label,
          receipt.checkedUrl,
          receipt.checkedAt,
          receipt.outcome,
          receipt.message ?? null,
          receipt.workspaceKey,
          receipt.remoteSessionId ?? null,
          receipt.sessionId,
          receipt.turnId,
          receipt.browserId,
          receipt.browserGeneration,
          receipt.tabId,
          scope.windowId,
          scope.guestId,
          scope.guestGeneration,
          scope.documentGeneration,
          scope.capabilityGeneration,
        ]),
      )
      .digest("base64url");
  }
}
