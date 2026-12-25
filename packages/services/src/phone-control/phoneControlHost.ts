// The Local Host side of chat-scoped phone control (specs/orvlet-engine-tensorfold-rows-1702-1706.md,
// row 1706): the durable policy file, the UI service, the runtime preference of a locked
// conversation and the agent's `interaction/phoneControlExecute` handler. One owner: the
// PhoneControlService instance created here.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  PHONE_GRANT_MAX_ACTIONS,
  isRemoteWorkspaceIdentity,
  phoneControlAllowRequestSchema,
  phoneConversationKey,
  type OrvletPhoneControlExecuteParams,
  type OrvletPhoneControlExecuteResult,
  type PhoneChatGrant,
  type PhoneControlConversationView,
  type PhoneControlRuntimePreference,
  type PhoneConversationPolicyState,
  type PhoneScreenObservation,
} from "@orvlet/shared";
import type { IPhoneControlService, PhoneControlTarget } from "./phoneControl.js";
import { PhoneControlService, type PhoneControlPolicyStore } from "./phoneControlService.js";
import type { PhoneDeviceAdapter } from "./phoneDevices.js";

/** The policy file: owner-only, written atomically; an unreadable file is an error, never an unlock. */
export function createPhoneControlPolicyFile(path: string): PhoneControlPolicyStore {
  return {
    async load() {
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
        throw error;
      }
      const parsed = JSON.parse(text) as { version?: number; conversations?: Record<string, PhoneConversationPolicyState> };
      if (parsed.version !== 1 || typeof parsed.conversations !== "object" || parsed.conversations === null) {
        throw new Error("The phone control policy file is not readable; phone-local chats stay locked until it is repaired.");
      }
      return parsed.conversations;
    },
    async save(conversations) {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify({ version: 1, conversations }, null, 2), { mode: 0o600 });
      await rename(temporary, path);
    },
  };
}

function targetKey(target: { workspacePath: string; workspaceIdentity?: string | undefined; sessionId: string }): string {
  return phoneConversationKey(target.workspaceIdentity?.trim() || target.workspacePath, target.sessionId);
}

function isRemote(target: { workspaceIdentity?: string | undefined; remoteSessionId?: string | undefined }): boolean {
  const identity = target.workspaceIdentity?.trim();
  return Boolean(target.remoteSessionId) || Boolean(identity && isRemoteWorkspaceIdentity(identity));
}

function grantView(grant: PhoneChatGrant): NonNullable<PhoneControlConversationView["grant"]> {
  return {
    platform: grant.platform === "iphone-wda" ? "iphone-wda" : "android-adb",
    device: grant.deviceSerialOrEndpoint,
    expiresAt: grant.expiresAt,
    actionsRemaining: Math.max(0, PHONE_GRANT_MAX_ACTIONS - grant.dispatchedActions),
    grantedAt: grant.grantedAt,
    dispatchedActions: grant.dispatchedActions,
    pausedForUnchanged: grant.pausedForUnchanged,
  };
}

function observationView(observation: PhoneScreenObservation) {
  return {
    observationId: observation.observationId,
    foregroundApp: observation.foregroundApp.slice(0, 256),
    lockState: observation.lockState,
    isPasswordScreen: observation.isPasswordScreen,
    dimensions: observation.dimensions,
    // A password field's label is withheld as well as its value.
    elements: observation.elements.slice(0, 200).map((element) => ({
      id: element.id,
      label: element.role === "secure-textfield" ? "" : element.label.slice(0, 200),
      role: element.role,
      bounds: element.bounds,
      ...(element.focused ? { focused: true } : {}),
    })),
  };
}

export interface PhoneControlHost {
  readonly service: IPhoneControlService;
  /** Present only for a locked conversation; `grant` only while one is active. */
  runtimePreference(target: { workspacePath: string; workspaceIdentity?: string; sessionId: string }): Promise<{ phoneControl?: PhoneControlRuntimePreference }>;
  /** Locked conversations of a workspace, by session id (cross-chat search and retrieval skip them). */
  lockedSessionIds(workspaceKey: string): Promise<Set<string>>;
  /** A fork of a locked conversation is locked too (without the grant). */
  inheritFork(source: PhoneControlTarget, forkSessionId: string): Promise<void>;
  execute(params: OrvletPhoneControlExecuteParams, workspace: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string }): Promise<OrvletPhoneControlExecuteResult>;
}

export function createPhoneControlHost(options: {
  policyFile: string;
  adapter: PhoneDeviceAdapter;
  /** Whether the conversation's current model runs on this Mac (loopback or on-device provider). */
  isSessionModelLocal: (target: PhoneControlTarget) => Promise<boolean>;
  /** Web research turned on for this conversation (refused before a grant). */
  isWebResearchOn?: () => Promise<boolean>;
  /** Sends the new preference to the conversation's open runtime (a stopped one reads it when it starts). */
  applyToOpenRuntime: (target: PhoneControlTarget, preference: PhoneControlRuntimePreference | null) => Promise<void>;
  /** The task a conversation was forked from (the Host task index), if any. */
  forkParentOf?: (target: PhoneControlTarget) => Promise<string | undefined>;
  now?: () => number;
}): PhoneControlHost {
  const core = new PhoneControlService({ store: createPhoneControlPolicyFile(options.policyFile), ...(options.now ? { now: options.now } : {}) });
  const viewOf = async (key: string): Promise<PhoneControlConversationView> => {
    const view = await core.view(key);
    return { phoneLocalOnly: view.phoneLocalOnly, ...(view.grant ? { grant: grantView(view.grant) } : {}) };
  };

  const preferenceOf = async (target: PhoneControlTarget): Promise<PhoneControlRuntimePreference | null> => {
    const view = await core.view(targetKey(target));
    if (!view.phoneLocalOnly) return null;
    const grant = view.grant ? grantView(view.grant) : undefined;
    return {
      localOnly: true,
      ...(grant ? { grant: { platform: grant.platform, device: grant.device, expiresAt: grant.expiresAt, actionsRemaining: grant.actionsRemaining } } : {}),
    };
  };
  const applyPreference = async (target: PhoneControlTarget) => {
    await options.applyToOpenRuntime(target, await preferenceOf(target)).catch(() => undefined);
  };

  const service: IPhoneControlService = {
    getConversation: async (target) => {
      await lockedWithForks(target);
      return viewOf(targetKey(target));
    },
    async listAndroidDevices() {
      const listed = await options.adapter.listAndroidDevices();
      return listed.ok ? { ok: true, devices: listed.value } : listed;
    },
    async pairAndroidWireless(request) {
      const paired = await options.adapter.pairAndroidWireless(request);
      return paired.ok ? { ok: true, serial: paired.value.serial } : paired;
    },
    async allowChat(target, request) {
      const parsed = phoneControlAllowRequestSchema.safeParse(request);
      if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Choose a phone." };
      if (isRemote(target)) return { ok: false, error: "Phone control is available only for local conversations on this Mac." };
      const result = await core.allowChatDurably({
        conversationId: targetKey(target),
        sessionId: target.sessionId,
        platform: parsed.data.platform,
        deviceSerialOrEndpoint: parsed.data.platform === "iphone-wda" ? parsed.data.device.trim().replace(/\/$/u, "") : parsed.data.device,
        isLocalModel: await options.isSessionModelLocal(target),
        isRemoteWorkspace: false,
        webSearchEnabled: (await options.isWebResearchOn?.()) ?? false,
      });
      if (!result.ok) return result;
      // The open runtime gets the PhoneControl tool and the local-only policy before the next turn.
      await applyPreference(target);
      return { ok: true, view: await viewOf(targetKey(target)) };
    },
    async disconnectChat(target) {
      await core.disconnectChatDurably(targetKey(target));
      await applyPreference(target);
      return viewOf(targetKey(target));
    },
  };

  /** A fork (or a fork of a fork) of a locked conversation is locked durably when first seen. */
  const lockedWithForks = async (target: PhoneControlTarget) => {
    const key = targetKey(target);
    let view = await core.view(key);
    if (view.phoneLocalOnly || !options.forkParentOf) return view;
    let current = target;
    const chain = [key];
    for (let depth = 0; depth < 16; depth += 1) {
      const parent = await options.forkParentOf(current).catch(() => undefined);
      if (!parent || parent === current.sessionId) break;
      current = { ...current, sessionId: parent };
      const parentKey = targetKey(current);
      if ((await core.view(parentKey)).phoneLocalOnly) {
        // Every fork between the locked ancestor and this conversation is locked as well.
        for (const descendant of chain) await core.forkConversationDurably(parentKey, descendant);
        view = await core.view(key);
        break;
      }
      chain.push(parentKey);
    }
    return view;
  };

  return {
    service,
    async runtimePreference(target) {
      await lockedWithForks(target);
      const preference = await preferenceOf(target);
      return preference ? { phoneControl: preference } : {};
    },
    async lockedSessionIds(workspaceKey) {
      const prefix = phoneConversationKey(workspaceKey, "");
      const ids = new Set<string>();
      for (const key of await core.lockedConversationIds()) if (key.startsWith(prefix)) ids.add(key.slice(prefix.length));
      return ids;
    },
    async inheritFork(source, forkSessionId) {
      await core.forkConversationDurably(targetKey(source), targetKey({ ...source, sessionId: forkSessionId }));
    },
    async execute(params, workspace) {
      if (isRemote({ ...workspace, ...(params.remoteSessionId ? { remoteSessionId: params.remoteSessionId } : {}) })) {
        return { ok: false, error: "Phone control is available only for local conversations on this Mac." };
      }
      const key = targetKey({
        workspacePath: workspace.workspacePath,
        ...(workspace.workspaceIdentity ? { workspaceIdentity: workspace.workspaceIdentity } : {}),
        sessionId: params.sessionId,
      });
      const read = (platform: PhoneChatGrant["platform"], device: string) => options.adapter.observe(platform, device);
      const outcome =
        params.command.kind === "observe"
          ? await core.observeForAgent(key, read)
          : await core.dispatchForAgent({
              conversationId: key,
              observationId: params.command.observationId,
              action: params.command.action,
              read,
              execute: async (platform, device, action, live) => {
                const done = await options.adapter.act(platform, device, action, live);
                return done.ok ? { ok: true } : done;
              },
            });
      if (!outcome.ok) return { ok: false, error: outcome.error.slice(0, 2_000) };
      const view = grantView(outcome.grant);
      return {
        ok: true,
        observation: observationView(outcome.observation),
        dispatchedActions: view.dispatchedActions,
        actionsRemaining: view.actionsRemaining,
        expiresAt: view.expiresAt,
        pausedForUnchanged: view.pausedForUnchanged,
      };
    },
  };
}

/** SearchSessions answers without phone-local conversations (they are never found from another chat). */
export function withPhoneLocalSessionsHidden<Request extends { workspace: { workspacePath: string; workspaceIdentity?: string | undefined } }>(
  search: (request: Request) => Promise<import("@orvlet/shared").OrvletSessionSearchResponse>,
  lockedSessionIds: (workspaceKey: string) => Promise<Set<string>>,
): (request: Request) => Promise<import("@orvlet/shared").OrvletSessionSearchResponse> {
  return async (request) => {
    const response = await search(request);
    if (!response.ok) return response;
    const locked = await lockedSessionIds(request.workspace.workspaceIdentity?.trim() || request.workspace.workspacePath);
    if (locked.size === 0) return response;
    const results = response.results.filter((result) => !locked.has(result.sessionId));
    return { ...response, results, total: Math.max(0, response.total - (response.results.length - results.length)) };
  };
}
