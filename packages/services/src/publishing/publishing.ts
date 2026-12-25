import { ServiceChannels } from "@orvlet/shared";
import type {
  PublishDestination,
  PublishDestinationInput,
  PublishRecord,
  PublishRequest,
  PublishSubject,
} from "@orvlet/shared/publishing";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * Publishing to destinations the user owns (specs/publishing.md): a secret gist under the user's
 * own GitHub account or a folder the user chose. Runs on the Local Host; nothing is sent without
 * an explicit Publish or Revoke.
 */
export interface SuggestedPublishFolder {
  path: string;
  name: string;
}

export interface IPublishingService {
  listDestinations(): Promise<PublishDestination[]>;
  addDestination(input: PublishDestinationInput): Promise<PublishDestination>;
  removeDestination(params: { id: string }): Promise<void>;
  /** Google Drive for desktop folders on this Mac; a directory listing only, no network. */
  suggestFolders(): Promise<SuggestedPublishFolder[]>;
  listPublications(params?: { subject?: PublishSubject }): Promise<PublishRecord[]>;
  publish(request: PublishRequest): Promise<PublishRecord>;
  revoke(params: { id: string }): Promise<PublishRecord>;
}

export const IPublishingService = createServiceDescriptor<IPublishingService>(ServiceChannels.Publishing);
