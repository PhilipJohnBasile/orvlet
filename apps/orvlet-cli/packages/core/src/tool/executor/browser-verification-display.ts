import { browserVerificationDisplayReceiptSchema } from "@orvlet/contracts";
import type { BrowserVerificationReceipt } from "@orvlet/contracts/browser-control";

/** Read only the Host-overwritten metadata channel; never interpret logs or JS values as checks. */
export function readBrowserVerificationDisplayChecks(output: unknown, officialMcp = false): BrowserVerificationReceipt[] {
  if (!output || typeof output !== "object" || Array.isArray(output)) return [];
  const meta = officialMcp
    ? (output as { _meta?: unknown })._meta
    : (output as { responseMeta?: unknown }).responseMeta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return [];
  const value = (meta as Record<string, unknown>)["orvlet/browserVerifications"];
  if (!Array.isArray(value)) return [];
  const receipts: BrowserVerificationReceipt[] = [];
  for (const item of value.slice(0, 20)) {
    const parsed = browserVerificationDisplayReceiptSchema.safeParse(item);
    if (parsed.success) receipts.push(parsed.data);
  }
  return receipts;
}
