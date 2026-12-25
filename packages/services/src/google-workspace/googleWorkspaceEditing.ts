// The in-place edit part of the Google Workspace Local Host service (specs/google-workspace-in-place-
// edit.md): the edit transport, the agent's edit requests, the Picker key and flow, and the access
// check. It shares the service's settings file, sign-in and readiness checks.
import {
  GOOGLE_WORKSPACE_FAILURE_CODES,
  GOOGLE_WORKSPACE_PICKER_KEY,
  googleWorkspacePickerInputSchema,
  orvletGoogleWorkspaceEditParamsSchema,
  tryParseGoogleFileReference,
  type GoogleWorkspaceFileAccess,
  type GoogleWorkspaceFilePickStart,
  type GoogleWorkspacePickedFile,
  type GoogleWorkspacePickerInput,
  type OrvletGoogleWorkspaceEditParams,
  type OrvletGoogleWorkspaceEditResponse,
} from "@orvlet/shared";
import type { ICredentialService } from "../credential/credential.js";
import type { GoogleEditTransport } from "./googleWorkspaceEdit.js";
import { checkGoogleFileAccess, createGoogleEditHost } from "./googleWorkspaceEditHost.js";
import type { GoogleWorkspaceEndpoints } from "./googleWorkspaceOAuth.js";
import { createGooglePickerFlow, mergePickedFiles } from "./googleWorkspacePickerFlow.js";

export interface GoogleEditingSettings {
  pickerAppId?: string;
  hasPickerKey?: true;
  picked?: GoogleWorkspacePickedFile[];
}

type ReadyFailure = { ok: false; code: (typeof GOOGLE_WORKSPACE_FAILURE_CODES)[number]; errorMessage: string };

export interface GoogleWorkspaceEditingDependencies<S extends GoogleEditingSettings> {
  credentials: ICredentialService;
  endpoints: GoogleWorkspaceEndpoints;
  fetch: typeof fetch;
  now: () => number;
  readSettings(): Promise<S>;
  updateSettings(change: (current: S) => S): Promise<S>;
  requireOnline(): Promise<void>;
  currentAccessToken(): Promise<string>;
  requireReady(): Promise<{ identity: string } | { failure: ReadyFailure }>;
  setLastError(message: string | undefined): void;
}

export function createGoogleWorkspaceEditing<S extends GoogleEditingSettings>(deps: GoogleWorkspaceEditingDependencies<S>) {
  const editHost = createGoogleEditHost();
  const editTransport = (): GoogleEditTransport => ({
    accessToken: async () => {
      await deps.requireOnline();
      return deps.currentAccessToken();
    },
    fetch: deps.fetch,
    endpoints: { docs: deps.endpoints.docs, sheets: deps.endpoints.sheets, slides: deps.endpoints.slides, drive: deps.endpoints.drive },
  });
  const picker = createGooglePickerFlow({
    appId: async () => {
      const settings = await deps.readSettings();
      return settings.hasPickerKey === true ? settings.pickerAppId : undefined;
    },
    developerKey: () => deps.credentials.load(GOOGLE_WORKSPACE_PICKER_KEY),
    accessToken: () => editTransport().accessToken(),
    record: async (added) => void (await deps.updateSettings((current) => ({ ...current, picked: mergePickedFiles(added, current.picked) }))),
    setLastError: deps.setLastError,
    scriptUrl: deps.endpoints.pickerScript,
    ...(deps.endpoints.testOrigin ? { testOrigin: deps.endpoints.testOrigin } : {}),
    fetch: deps.fetch,
    now: deps.now,
  });

  return {
    editTransport,
    isPickPending: () => picker.isPending(),

    async savePicker(input: GoogleWorkspacePickerInput): Promise<void> {
      const parsed = googleWorkspacePickerInputSchema.parse(input);
      const previous = await deps.readSettings();
      if (parsed.developerKey) await deps.credentials.save(GOOGLE_WORKSPACE_PICKER_KEY, parsed.developerKey);
      else if (previous.hasPickerKey !== true) throw new Error("Enter the browser API key of your Google Cloud project.");
      await deps.updateSettings((current) => ({ ...current, pickerAppId: parsed.appId, hasPickerKey: true as const }));
    },

    beginFilePick: (): Promise<GoogleWorkspaceFilePickStart> => picker.begin(),
    cancelFilePick: () => picker.cancel(),

    async checkFileAccess(request: { file: string }): Promise<GoogleWorkspaceFileAccess> {
      const reference = tryParseGoogleFileReference(String(request?.file ?? ""));
      if (!reference) return { ok: false, code: "invalid", message: "Paste a Google Docs, Sheets or Slides link." };
      const ready = await deps.requireReady();
      if ("failure" in ready) return { ok: false, code: ready.failure.code === "offline" ? "offline" : "notConnected", message: ready.failure.errorMessage };
      return checkGoogleFileAccess(editTransport(), reference.fileId);
    },

    async editForAgent(raw: OrvletGoogleWorkspaceEditParams): Promise<OrvletGoogleWorkspaceEditResponse> {
      const params = orvletGoogleWorkspaceEditParamsSchema.parse(raw);
      if (params.workspace.remoteSessionId) {
        return { ok: false, code: "workspace", errorMessage: "Google Docs, Sheets and Slides editing is not available in a remote workspace; the sign-in stays on this Mac." };
      }
      const ready = await deps.requireReady();
      if ("failure" in ready) return ready.failure;
      return editHost.handle(params, { transport: editTransport(), identity: ready.identity });
    },
  };
}
