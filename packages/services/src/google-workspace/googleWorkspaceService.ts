// Local Host owner of the Google Docs and Slides export (specs/google-docs-slides-export.md): the
// user's own OAuth client, the refresh token, the export journal and every request to Google.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GoogleEditTransport } from "./googleWorkspaceEdit.js";
import { createGoogleWorkspaceEditing } from "./googleWorkspaceEditing.js";
import { readPickedFiles } from "./googleWorkspacePickerFlow.js";
import {
  GOOGLE_CLIENT_ID_PATTERN,
  GOOGLE_PICKER_APP_ID_PATTERN,
  type GoogleWorkspacePickedFile,
  type OrvletGoogleWorkspaceEditParams,
  type OrvletGoogleWorkspaceEditResponse,
  GOOGLE_WORKSPACE_CLIENT_SECRET_KEY,
  GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY,
  GOOGLE_WORKSPACE_SCOPE,
  googleWorkspaceClientInputSchema,
  orvletGoogleWorkspaceDescribeParamsSchema,
  orvletGoogleWorkspaceExportParamsSchema,
  type GoogleWorkspaceClientInput,
  type GoogleWorkspaceConsent,
  type GoogleWorkspaceSignInStart,
  type GoogleWorkspaceState,
  type OrvletGoogleWorkspaceDescribeParams,
  type OrvletGoogleWorkspaceDescribeResponse,
  type OrvletGoogleWorkspaceExportParams,
  type OrvletGoogleWorkspaceExportResponse,
} from "@orvlet/shared";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  ExportJournalUnreadableError,
  FileExportJournal,
  createGoogleFetchTransport,
  exportToGoogleWorkspace,
  type ExportJournal,
} from "@orvlet/shared/google-workspace-export";
import type { ICredentialService } from "../credential/credential.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import type { IGoogleWorkspaceService } from "./googleWorkspace.js";
import {
  GoogleAuthError,
  buildGoogleAuthorizationUrl,
  exchangeGoogleCode,
  newGoogleSignInAttempt,
  refreshGoogleToken,
  resolveGoogleWorkspaceEndpoints,
  startGoogleCallbackListener,
  type GoogleCallbackListener,
  type GoogleTokenSet,
  type GoogleWorkspaceEndpoints,
} from "./googleWorkspaceOAuth.js";

const logger = createServiceLogger("googleWorkspace");
export const GOOGLE_WORKSPACE_ACCOUNT_ID = "google-workspace";

export interface GoogleWorkspaceServiceDependencies {
  credentials: ICredentialService;
  /** `{data root}/google-workspace` */
  directory: string;
  fetch: typeof fetch;
  isOffline?: () => Promise<boolean>;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  journal?: ExportJournal;
}

export interface GoogleWorkspaceAgentApi {
  exportForAgent(params: OrvletGoogleWorkspaceExportParams): Promise<OrvletGoogleWorkspaceExportResponse>;
  describeForAgent(params: OrvletGoogleWorkspaceDescribeParams): Promise<OrvletGoogleWorkspaceDescribeResponse>;
  /** In-place edits (specs/google-workspace-in-place-edit.md): the same sign-in's access tokens, never exposed. */
  editTransport(): GoogleEditTransport;
  /** ReadGoogleSelection / ProposeGoogleEdit / ApplyGoogleEdit (interaction/googleWorkspaceEdit). */
  editForAgent(params: OrvletGoogleWorkspaceEditParams): Promise<OrvletGoogleWorkspaceEditResponse>;
}


interface StoredSettings {
  version: 1;
  clientId?: string;
  /** A client secret is in the credential store (so status never decrypts a secret). */
  hasSecret?: true;
  /** Present exactly while a refresh token is saved for this account. */
  identity?: string;
  signInNeeded?: boolean;
  /** Google Picker: the Cloud project number; the developer key is in the credential store. */
  pickerAppId?: string;
  hasPickerKey?: true;
  picked?: GoogleWorkspacePickedFile[];
}


const SCOPE_DESCRIPTION =
  "See and edit only the Google Docs, Sheets, Slides and other files that Orvlet creates or that you pick with Orvlet's file picker in your Google Drive. It cannot see the rest of your Drive.";

export function createGoogleWorkspaceService(deps: GoogleWorkspaceServiceDependencies): IGoogleWorkspaceService & GoogleWorkspaceAgentApi {
  const now = deps.now ?? Date.now;
  const settingsFile = join(deps.directory, "settings.json");
  const endpoints: GoogleWorkspaceEndpoints = resolveGoogleWorkspaceEndpoints(deps.env, (message) => logger.warn(undefined, message));
  const journal = deps.journal ?? new FileExportJournal(join(deps.directory, "export-journal.json"), now);
  let pending: { listener: GoogleCallbackListener; done: Promise<void> } | undefined;
  let lastError: string | undefined;
  let accessToken: GoogleTokenSet | undefined;

  async function readSettings(): Promise<StoredSettings> {
    let text: string;
    try {
      text = await readFile(settingsFile, "utf8");
    } catch {
      return { version: 1 };
    }
    try {
      const parsed = JSON.parse(text) as Partial<StoredSettings>;
      if (parsed.version !== 1) throw new Error("version");
      return {
        version: 1,
        ...(typeof parsed.clientId === "string" && GOOGLE_CLIENT_ID_PATTERN.test(parsed.clientId) ? { clientId: parsed.clientId } : {}),
        ...(parsed.hasSecret === true ? { hasSecret: true as const } : {}),
        ...(typeof parsed.identity === "string" && parsed.identity ? { identity: parsed.identity.slice(0, 320) } : {}),
        ...(parsed.signInNeeded === true ? { signInNeeded: true } : {}),
        ...(typeof parsed.pickerAppId === "string" && GOOGLE_PICKER_APP_ID_PATTERN.test(parsed.pickerAppId) ? { pickerAppId: parsed.pickerAppId } : {}),
        ...(parsed.hasPickerKey === true ? { hasPickerKey: true as const } : {}),
        ...(readPickedFiles(parsed.picked).length ? { picked: readPickedFiles(parsed.picked) } : {}),
      };
    } catch {
      await rename(settingsFile, `${settingsFile}.unreadable-${now()}`).catch(() => undefined);
      return { version: 1 };
    }
  }
  async function updateSettings(change: (current: StoredSettings) => StoredSettings): Promise<StoredSettings> {
    await mkdir(dirname(settingsFile), { recursive: true });
    return withFileLock(settingsFile, async () => {
      const next = change(await readSettings());
      await atomicWritePrivateTextFile(settingsFile, `${JSON.stringify(next)}\n`);
      return next;
    });
  }

  async function state(): Promise<GoogleWorkspaceState> {
    // Status never decrypts a secret: the settings file records what was saved.
    const settings = await readSettings();
    const signedIn = Boolean(settings.identity) && settings.signInNeeded !== true;
    return {
      ...(settings.clientId ? { clientId: settings.clientId } : {}),
      hasClientSecret: settings.hasSecret === true,
      ...(signedIn && settings.identity ? { identity: settings.identity } : {}),
      signedIn,
      signInNeeded: settings.signInNeeded === true && !signedIn,
      signInPending: pending !== undefined,
      ...(lastError ? { lastError } : {}),
      ...(settings.pickerAppId ? { pickerAppId: settings.pickerAppId } : {}),
      hasPickerKey: settings.hasPickerKey === true,
      filePickPending: editing.isPickPending(),
      pickedFiles: settings.picked ?? [],
    };
  }

  async function requireOnline(): Promise<void> {
    if (await deps.isOffline?.()) throw new GoogleAuthError("network", "Work offline is on, so Orvlet will not contact Google.");
  }

  async function currentAccessToken(): Promise<string> {
    if (accessToken && accessToken.expiresAt - now() > 60_000) return accessToken.accessToken;
    const settings = await readSettings();
    const [secret, refresh] = await Promise.all([deps.credentials.load(GOOGLE_WORKSPACE_CLIENT_SECRET_KEY), deps.credentials.load(GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY)]);
    if (!settings.clientId || !secret || !refresh) throw new GoogleAuthError("signInNeeded", "Google is not connected. Sign in under Settings > Connectors.");
    try {
      const token = await refreshGoogleToken(deps.fetch, endpoints.token, { clientId: settings.clientId, clientSecret: secret, refreshToken: refresh }, now());
      if (token.scope && !token.scope.split(/\s+/u).includes(GOOGLE_WORKSPACE_SCOPE)) throw new GoogleAuthError("signInNeeded", "The saved sign-in no longer has the Drive file permission. Sign in again.");
      accessToken = token;
      // Google may rotate the refresh token.
      if (token.refreshToken && token.refreshToken !== refresh) await deps.credentials.save(GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY, token.refreshToken);
      return token.accessToken;
    } catch (error) {
      if (error instanceof GoogleAuthError && error.code === "signInNeeded") {
        accessToken = undefined;
        await deps.credentials.delete(GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY);
        await updateSettings(({ identity: _gone, ...current }) => ({ ...current, signInNeeded: true }));
        lastError = error.message;
      }
      throw error;
    }
  }

  async function fetchIdentity(token: string): Promise<string> {
    const response = await deps.fetch(`${endpoints.drive}/about?fields=${encodeURIComponent("user(emailAddress)")}`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new GoogleAuthError("rejected", `Google did not confirm the signed-in account (HTTP ${response.status}).`);
    const body = (await response.json().catch(() => undefined)) as { user?: { emailAddress?: unknown } } | undefined;
    const email = body?.user?.emailAddress;
    if (typeof email !== "string" || !email.includes("@") || email.length > 320) throw new GoogleAuthError("rejected", "Google did not report the signed-in account.");
    return email;
  }

  async function finishSignIn(listener: GoogleCallbackListener, attempt: ReturnType<typeof newGoogleSignInAttempt>, clientId: string, clientSecret: string): Promise<void> {
    try {
      const code = await listener.code;
      const token = await exchangeGoogleCode(deps.fetch, endpoints.token, { clientId, clientSecret, code, verifier: attempt.verifier, redirectUri: listener.redirectUri }, now());
      if (!token.refreshToken) throw new GoogleAuthError("rejected", "Google did not return a refresh token. Remove Orvlet from your Google account's third-party access and sign in again.");
      if (!token.scope.split(/\s+/u).includes(GOOGLE_WORKSPACE_SCOPE)) throw new GoogleAuthError("rejected", "Google did not grant the Drive file permission, so nothing was saved.");
      const identity = await fetchIdentity(token.accessToken);
      await deps.credentials.save(GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY, token.refreshToken);
      await updateSettings((current) => ({ version: 1, ...(current.clientId ? { clientId: current.clientId } : {}), ...(current.hasSecret ? { hasSecret: true as const } : {}), identity }));
      accessToken = token;
      lastError = undefined;
    } catch (error) {
      lastError = error instanceof GoogleAuthError ? error.message : "Google sign-in failed.";
      if (!(error instanceof GoogleAuthError)) logger.warn(undefined, "Google sign-in failed", error);
    } finally {
      pending = undefined;
    }
  }

  async function requireReady(): Promise<{ identity: string } | { failure: Extract<OrvletGoogleWorkspaceExportResponse, { ok: false }> }> {
    if (await deps.isOffline?.()) return { failure: { ok: false, code: "offline", errorMessage: "Work offline is on, so Orvlet will not contact Google." } };
    const current = await state();
    if (current.signInNeeded) return { failure: { ok: false, code: "signInNeeded", errorMessage: "Google needs you to sign in again under Settings > Connectors > Google Docs and Slides." } };
    if (!current.signedIn || !current.identity) return { failure: { ok: false, code: "notConnected", errorMessage: "Google Docs and Slides is not connected. The user can connect it under Settings > Connectors > Google Docs and Slides." } };
    return { identity: current.identity };
  }

  const editing = createGoogleWorkspaceEditing<StoredSettings>({
    credentials: deps.credentials,
    endpoints,
    fetch: deps.fetch,
    now,
    readSettings,
    updateSettings,
    requireOnline,
    currentAccessToken,
    requireReady,
    setLastError: (message) => {
      lastError = message;
    },
  });

  const refuseRemote = (workspace: { remoteSessionId?: string }) =>
    workspace.remoteSessionId ? ({ ok: false, code: "workspace", errorMessage: "Google Docs and Slides export is not available in a remote workspace; the sign-in stays on this Mac." } as const) : undefined;

  return {
    getState: state,

    async saveClient(input: GoogleWorkspaceClientInput) {
      const parsed = googleWorkspaceClientInputSchema.parse(input);
      if (pending) throw new Error("Finish or cancel the sign-in in progress first.");
      const previous = await readSettings();
      if (parsed.clientSecret) await deps.credentials.save(GOOGLE_WORKSPACE_CLIENT_SECRET_KEY, parsed.clientSecret);
      else if (previous.hasSecret !== true) throw new Error("Enter the client secret of your Google OAuth client.");
      const hasSecret = { hasSecret: true as const };
      // A different client, or a new secret, cannot use the old grant.
      if ((previous.clientId && previous.clientId !== parsed.clientId) || parsed.clientSecret) {
        await deps.credentials.delete(GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY);
        accessToken = undefined;
        await updateSettings((current) => ({
          version: 1,
          clientId: parsed.clientId,
          ...hasSecret,
          ...(current.pickerAppId ? { pickerAppId: current.pickerAppId } : {}),
          ...(current.hasPickerKey ? { hasPickerKey: true as const } : {}),
        }));
      } else {
        await updateSettings((current) => ({ ...current, clientId: parsed.clientId, ...hasSecret }));
      }
      lastError = undefined;
      return state();
    },

    async describeSignIn(): Promise<GoogleWorkspaceConsent> {
      const settings = await readSettings();
      if (!settings.clientId || settings.hasSecret !== true) throw new Error("Save your Google OAuth client ID and client secret first.");
      return {
        clientId: settings.clientId,
        authorizationEndpoint: endpoints.authorize,
        tokenEndpoint: endpoints.token,
        scopes: [{ scope: GOOGLE_WORKSPACE_SCOPE, description: SCOPE_DESCRIPTION }],
        redirectDescription: "A one-time page on this Mac (127.0.0.1, a random port, 10 minutes) receives Google's answer. The sign-in code never leaves this Mac except to Google's token endpoint.",
        testSeam: endpoints.testOrigin !== undefined,
      };
    },

    async beginSignIn(request): Promise<GoogleWorkspaceSignInStart> {
      const settings = await readSettings();
      const secret = await deps.credentials.load(GOOGLE_WORKSPACE_CLIENT_SECRET_KEY);
      if (!settings.clientId || !secret) throw new Error("Save your Google OAuth client ID and client secret first.");
      if (request.confirmClientId !== settings.clientId) throw new Error("The client ID shown in the consent is not the saved one. Review it and try again.");
      await requireOnline();
      pending?.listener.close();
      await pending?.done;
      lastError = undefined;
      const attempt = newGoogleSignInAttempt();
      const listener = await startGoogleCallbackListener({ expectedState: attempt.state });
      const authUrl = buildGoogleAuthorizationUrl({ authorize: endpoints.authorize, clientId: settings.clientId, redirectUri: listener.redirectUri, attempt });
      pending = { listener, done: finishSignIn(listener, attempt, settings.clientId, secret) };
      if (endpoints.testOrigin) {
        // Test seam: the loopback stand-in answers with a redirect to our listener; no system browser opens.
        void deps.fetch(authUrl, { redirect: "follow", signal: AbortSignal.timeout(30_000) }).catch(() => listener.close());
        return { authUrl, followed: true };
      }
      return { authUrl, followed: false };
    },

    async cancelSignIn() {
      pending?.listener.close();
      await pending?.done;
      return state();
    },

    async signOut() {
      pending?.listener.close();
      await pending?.done;
      accessToken = undefined;
      await deps.credentials.delete(GOOGLE_WORKSPACE_REFRESH_TOKEN_KEY);
      await updateSettings(({ identity: _gone, signInNeeded: _cleared, ...current }) => current);
      lastError = undefined;
      return state();
    },

    async savePicker(input) {
      await editing.savePicker(input);
      return state();
    },
    beginFilePick: () => editing.beginFilePick(),
    async cancelFilePick() {
      await editing.cancelFilePick();
      return state();
    },
    checkFileAccess: (request) => editing.checkFileAccess(request),
    editTransport: editing.editTransport,
    editForAgent: (raw) => editing.editForAgent(raw),

    async describeForAgent(raw) {
      const params = orvletGoogleWorkspaceDescribeParamsSchema.parse(raw);
      const remote = refuseRemote(params.workspace);
      if (remote) return remote;
      const ready = await requireReady();
      return "failure" in ready ? ready.failure : { ok: true, identity: ready.identity };
    },

    async exportForAgent(raw) {
      const params = orvletGoogleWorkspaceExportParamsSchema.parse(raw);
      const remote = refuseRemote(params.workspace);
      if (remote) return remote;
      const ready = await requireReady();
      if ("failure" in ready) return ready.failure;
      try {
        await currentAccessToken();
      } catch (error) {
        if (error instanceof GoogleAuthError) return { ok: false, code: error.code === "signInNeeded" ? "signInNeeded" : "network", errorMessage: error.message };
        throw error;
      }
      const exportRequestId =
        params.exportRequestId ??
        `orv-${createHash("sha256").update(JSON.stringify([params.sessionId, params.kind, params.folderId ?? null, params.content])).digest("hex").slice(0, 40)}`;
      const origins = endpoints.testOrigin ? [endpoints.testOrigin] : [];
      try {
        const result = await exportToGoogleWorkspace({
          kind: params.kind,
          content: params.content,
          accountId: GOOGLE_WORKSPACE_ACCOUNT_ID,
          expectedIdentity: ready.identity,
          ...(params.folderId ? { folderId: params.folderId } : {}),
          requestId: exportRequestId,
          transport: createGoogleFetchTransport(currentAccessToken, origins, 30_000, deps.fetch),
          journal,
          endpoints: { drive: endpoints.drive, docs: endpoints.docs, slides: endpoints.slides },
          ...(params.acknowledgeUncertain ? { acknowledgeUncertain: true } : {}),
          now,
        });
        return { ok: true, ...result, ...(result.mismatches ? { mismatches: result.mismatches.slice(0, 50) } : {}), identity: ready.identity };
      } catch (error) {
        if (error instanceof ExportJournalUnreadableError) return { ok: false, code: "journal", errorMessage: error.message };
        logger.warn(undefined, "Google export failed", error);
        return { ok: false, code: "unavailable", errorMessage: "The export stopped unexpectedly. Check Google Drive before trying again." };
      }
    },
  };
}
