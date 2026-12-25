// Browser-safe contract of the Local Host's activity ledger (specs/activity-ledger.md, row 2784).
import { ServiceChannels } from "@orvlet/shared";
import type { ActivityEntry, ActivityKind } from "@orvlet/shared/activityLedger";
import { createServiceDescriptor } from "../descriptors.js";

export interface ActivityLedgerQuery {
  text?: string;
  kind?: ActivityKind;
  taskId?: string;
  since?: number;
  limit?: number;
}

export interface ActivityLedgerExport {
  /** The signed text (see canonicalLedgerExport). */
  text: string;
  hashHex: string;
  signatureBase64: string;
  keyId: string;
  /** SPKI DER, base64. */
  publicKeyBase64: string;
  backend: "software-ed25519" | "secure-enclave-p256";
  count: number;
}

export interface IActivityLedgerService {
  /** Newest first. */
  listActivity(query?: ActivityLedgerQuery): Promise<{ entries: ActivityEntry[]; total: number }>;
  /** Signed export of the entries a query matches; nothing is sent anywhere. */
  exportActivity(query?: ActivityLedgerQuery): Promise<ActivityLedgerExport>;
  /** Removes one entry from the ledger (the record, not the action). */
  forgetActivity(params: { entryId: string }): Promise<{ removed: boolean }>;
}

export const IActivityLedgerService = createServiceDescriptor<IActivityLedgerService>(ServiceChannels.ActivityLedger);
