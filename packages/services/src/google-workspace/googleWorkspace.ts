// Google Docs and Slides export on the Local Host (specs/google-docs-slides-export.md): the user's
// own OAuth client, sign-in with consent, and status. Exporting and editing are reachable only from the
// agent tools; the Picker and the access check serve the composer's Google file menu.
import {
  ServiceChannels,
  type GoogleWorkspaceClientInput,
  type GoogleWorkspaceConsent,
  type GoogleWorkspaceFileAccess,
  type GoogleWorkspaceFilePickStart,
  type GoogleWorkspacePickerInput,
  type GoogleWorkspaceSignInStart,
  type GoogleWorkspaceState,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface IGoogleWorkspaceService {
  getState(): Promise<GoogleWorkspaceState>;
  /** Saves the client ID and, when given, the client secret (never read back). Makes no request. */
  saveClient(input: GoogleWorkspaceClientInput): Promise<GoogleWorkspaceState>;
  /** What the sign-in will ask for. Contacts nothing. */
  describeSignIn(): Promise<GoogleWorkspaceConsent>;
  /** Starts the sign-in after the user accepted the consent; `confirmClientId` must equal the saved client ID. */
  beginSignIn(request: { confirmClientId: string }): Promise<GoogleWorkspaceSignInStart>;
  cancelSignIn(): Promise<GoogleWorkspaceState>;
  /** Deletes the refresh token and the signed-in identity; the client is kept. */
  signOut(): Promise<GoogleWorkspaceState>;
  /** In-place edits (specs/google-workspace-in-place-edit.md): saves the Picker project number and, when given, the developer key. */
  savePicker(input: GoogleWorkspacePickerInput): Promise<GoogleWorkspaceState>;
  /** Starts Google's Picker on a one-time page on this Mac; the UI opens `pickUrl` unless `followed`. */
  beginFilePick(): Promise<GoogleWorkspaceFilePickStart>;
  cancelFilePick(): Promise<GoogleWorkspaceState>;
  /** The Drive name and type of a linked file, or why Orvlet cannot use it yet. Contacts Google. */
  checkFileAccess(request: { file: string }): Promise<GoogleWorkspaceFileAccess>;
}

export const IGoogleWorkspaceService = createServiceDescriptor<IGoogleWorkspaceService>(ServiceChannels.GoogleWorkspace);
