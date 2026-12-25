// UI view of the Local Host guest-inbox service (row 3155). The Host proxy is an optional accessor
// member; an older Host leaves it absent so the panel simply hides and a Main upload is answered failed.
import type {
  CollabInboxChange,
  CollabInboxDismissAdmission,
  CollabInboxEndShareParams,
  CollabInboxHoldAdmission,
  CollabInboxHoldParams,
  CollabInboxListParams,
  CollabInboxRequestParams,
  CollabInboxRequestView,
  CollabInboxRetainGuestsParams,
  CollabInboxSendAdmission,
} from "@orvlet/shared/collab-inbox";

export interface CollabInboxSubscription {
  dispose(): void;
}

export interface CollabInboxUiService {
  hold(params: CollabInboxHoldParams): Promise<CollabInboxHoldAdmission>;
  list(params: CollabInboxListParams): Promise<CollabInboxRequestView[]>;
  send(params: CollabInboxRequestParams): Promise<CollabInboxSendAdmission>;
  cancel(params: CollabInboxRequestParams): Promise<CollabInboxDismissAdmission>;
  dismiss(params: CollabInboxRequestParams): Promise<CollabInboxDismissAdmission>;
  endShare(params: CollabInboxEndShareParams): Promise<number>;
  retainGuests(params: CollabInboxRetainGuestsParams): Promise<number>;
  onDidChange(listener: (change: CollabInboxChange) => void): CollabInboxSubscription;
}

export function resolveCollabInboxService(services: unknown): CollabInboxUiService | null {
  const candidate = (services as { collabInboxService?: unknown } | null | undefined)?.collabInboxService;
  if (!candidate || typeof candidate !== "object") return null;
  const service = candidate as Partial<CollabInboxUiService>;
  return typeof service.hold === "function" && typeof service.list === "function" && typeof service.send === "function"
    ? (candidate as CollabInboxUiService)
    : null;
}
