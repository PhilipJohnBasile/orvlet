// The Local Host owner of the guest question inbox for a `/collab` share (row 3155). One service
// instance per Host, partitioned by the exact task scope. It owns held request records and their
// disposable copies, and sends a released request through the existing task prompt path.
import type { Event } from "@orvlet/rpc";
import {
  COLLAB_INBOX_SERVICE_CHANNEL,
  type CollabInboxChange,
  type CollabInboxDismissAdmission,
  type CollabInboxEndShareParams,
  type CollabInboxHoldAdmission,
  type CollabInboxHoldParams,
  type CollabInboxListParams,
  type CollabInboxRequestParams,
  type CollabInboxRequestView,
  type CollabInboxRetainGuestsParams,
  type CollabInboxSendAdmission,
} from "@orvlet/shared/collab-inbox";
import { createServiceDescriptor } from "../descriptors.js";

export interface ICollabInboxService {
  /** Copies Main's staging bytes into owned held files, or refuses before any record exists. */
  hold(params: CollabInboxHoldParams): Promise<CollabInboxHoldAdmission>;
  /** Held requests of one sharing session and exact task scope, oldest first. */
  list(params: CollabInboxListParams): Promise<CollabInboxRequestView[]>;
  /** Releases one request to the task under its current permission mode; at most once. */
  send(params: CollabInboxRequestParams): Promise<CollabInboxSendAdmission>;
  /** Deletes one held request and its owned copies. */
  /** Fences a late hold for this exact share/request/task; never retracts admitted Send. */
  cancel(params: CollabInboxRequestParams): Promise<CollabInboxDismissAdmission>;
  dismiss(params: CollabInboxRequestParams): Promise<CollabInboxDismissAdmission>;
  /** Ends one sharing session: deletes every held request and owned copy for it. */
  endShare(params: CollabInboxEndShareParams): Promise<number>;
  /** Drops held requests from guests no longer connected to the session. */
  retainGuests(params: CollabInboxRetainGuestsParams): Promise<number>;
  readonly onDidChange: Event<CollabInboxChange>;
}

export const ICollabInboxService = createServiceDescriptor<ICollabInboxService>(
  COLLAB_INBOX_SERVICE_CHANNEL,
);
