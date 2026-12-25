// Chat-scoped physical phone control service with durable local-only conversation lock
// (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706).
import {
  PHONE_GRANT_DURATION_MS,
  PHONE_GRANT_MAX_ACTIONS,
  PHONE_GRANT_MAX_UNCHANGED_STEPS,
  normalizeControlSignature,
  verifyPhoneActionPreconditions,
  type PhoneChatGrant,
  type PhoneControlAction,
  type PhoneConversationPolicyState,
  type PhonePlatform,
  type PhoneScreenObservation,
} from "@orvlet/shared";

export interface PhoneControlGuardCheckInput {
  conversationId: string;
  isLocalModel: boolean;
  isRemoteWorkspace?: boolean;
  webSearchEnabled?: boolean;
  pluginsEnabled?: boolean;
  webhooksEnabled?: boolean;
}

/** Durable storage of the conversation policy (the Local Host's JSON file); absent keeps it in memory. */
export interface PhoneControlPolicyStore {
  load(): Promise<Record<string, PhoneConversationPolicyState>>;
  save(conversations: Record<string, PhoneConversationPolicyState>): Promise<void>;
}

/** What the runtime and the UI see of one conversation. */
export interface PhoneControlView {
  phoneLocalOnly: boolean;
  grant?: PhoneChatGrant;
}

export class PhoneControlService {
  private readonly conversations = new Map<string, PhoneConversationPolicyState>();
  private readonly now: () => number;
  private readonly store: PhoneControlPolicyStore | undefined;
  /** The latest observation the model saw per conversation (in memory only, never persisted). */
  private readonly approved = new Map<string, PhoneScreenObservation>();
  private loaded: Promise<void> | undefined;
  private saving: Promise<void> = Promise.resolve();
  /** One device action per conversation at a time. */
  private readonly busy = new Set<string>();

  constructor(options?: { now?: () => number; store?: PhoneControlPolicyStore }) {
    this.now = options?.now ?? (() => Date.now());
    this.store = options?.store;
  }

  /** Loads the durable policy once; a missing or unreadable file starts empty (never unlocks a loaded lock). */
  ready(): Promise<void> {
    this.loaded ??= (async () => {
      if (!this.store) return;
      const data = await this.store.load();
      for (const [key, state] of Object.entries(data)) {
        if (state && typeof state === "object" && state.phoneLocalOnly === true) this.conversations.set(key, state);
      }
    })();
    return this.loaded;
  }

  private persist(): Promise<void> {
    if (!this.store) return Promise.resolve();
    const snapshot = Object.fromEntries([...this.conversations].filter(([, state]) => state.phoneLocalOnly));
    // Writes are serialized so a later state never loses to an earlier one.
    this.saving = this.saving.catch(() => undefined).then(() => this.store!.save(snapshot));
    return this.saving;
  }

  /** The conversation's lock and its active grant (an expired grant is dropped). */
  async view(conversationId: string): Promise<PhoneControlView> {
    await this.ready();
    const state = this.conversations.get(conversationId);
    if (!state) return { phoneLocalOnly: false };
    if (state.activeGrant && this.now() >= state.activeGrant.expiresAt) {
      delete state.activeGrant;
      this.approved.delete(conversationId);
      await this.persist();
    }
    return { phoneLocalOnly: state.phoneLocalOnly, ...(state.activeGrant ? { grant: { ...state.activeGrant } } : {}) };
  }

  /** Every locked conversation key (for cross-chat retrieval filters). */
  async lockedConversationIds(): Promise<Set<string>> {
    await this.ready();
    return new Set([...this.conversations].filter(([, state]) => state.phoneLocalOnly).map(([key]) => key));
  }

  /** `allowChat` that persists the lock before the grant is reported. */
  async allowChatDurably(input: Parameters<PhoneControlService["allowChat"]>[0]) {
    await this.ready();
    const result = this.allowChat(input);
    if (result.ok) await this.persist();
    return result;
  }

  async disconnectChatDurably(conversationId: string): Promise<PhoneConversationPolicyState> {
    await this.ready();
    const state = this.disconnectChat(conversationId);
    this.approved.delete(conversationId);
    await this.persist();
    return state;
  }

  async forkConversationDurably(sourceConversationId: string, forkedConversationId: string): Promise<PhoneConversationPolicyState> {
    await this.ready();
    const state = this.forkConversation(sourceConversationId, forkedConversationId);
    if (state.phoneLocalOnly) await this.persist();
    return state;
  }

  /**
   * Reads the granted device's screen for the model and remembers it as the observation the next
   * action must be verified against. Bounded labels only; the screenshot never leaves the adapter.
   */
  async observeForAgent(
    conversationId: string,
    read: (platform: PhonePlatform, device: string) => Promise<{ ok: true; value: PhoneScreenObservation } | { ok: false; error: string }>,
  ): Promise<{ ok: true; observation: PhoneScreenObservation; grant: PhoneChatGrant } | { ok: false; error: string }> {
    const view = await this.view(conversationId);
    if (!view.grant) return { ok: false, error: "This chat has no active phone control grant. Ask the user to choose Allow this chat." };
    const observed = await read(view.grant.platform, view.grant.deviceSerialOrEndpoint);
    if (!observed.ok) return observed;
    this.approved.set(conversationId, observed.value);
    return { ok: true, observation: observed.value, grant: view.grant };
  }

  /**
   * One model action: the grant limits, then a fresh read of the screen compared with the approved
   * observation (session, observation id, lock, password screen, pixels, target), then the device
   * action, then a read after it for the unchanged-screen pause. Counts and pauses are persisted.
   */
  async dispatchForAgent(input: {
    conversationId: string;
    observationId: string;
    action: PhoneControlAction;
    read: (platform: PhonePlatform, device: string) => Promise<{ ok: true; value: PhoneScreenObservation } | { ok: false; error: string }>;
    execute: (platform: PhonePlatform, device: string, action: PhoneControlAction, live: PhoneScreenObservation) => Promise<{ ok: true } | { ok: false; error: string }>;
  }): Promise<
    | { ok: true; observation: PhoneScreenObservation; grant: PhoneChatGrant }
    | { ok: false; error: string }
  > {
    await this.ready();
    if (this.busy.has(input.conversationId)) return { ok: false, error: "Another phone action of this chat is still running." };
    this.busy.add(input.conversationId);
    try {
      const view = await this.view(input.conversationId);
      const state = this.conversations.get(input.conversationId);
      const grant = state?.activeGrant;
      if (!view.grant || !grant) return { ok: false, error: "No active phone control grant for this conversation." };
      if (grant.pausedForUnchanged) return { ok: false, error: "Phone control is paused after three actions with no screen change." };
      if (grant.dispatchedActions >= PHONE_GRANT_MAX_ACTIONS) return { ok: false, error: "Phone control reached the 40-action session limit." };
      const approved = this.approved.get(input.conversationId);
      if (!approved || approved.observationId !== input.observationId) {
        return { ok: false, error: "Observe the screen first and pass that observation_id; the action is bound to it." };
      }
      const live = await input.read(grant.platform, grant.deviceSerialOrEndpoint);
      if (!live.ok) return live;
      // The live read re-checks the approved observation of the same device session.
      const bound: PhoneScreenObservation = { ...live.value, observationId: live.value.sessionId === approved.sessionId ? approved.observationId : live.value.observationId };
      const precheck = verifyPhoneActionPreconditions({ action: input.action, approvedObservation: approved, liveObservation: bound, now: this.now() });
      if (!precheck.ok) return precheck;
      const executed = await input.execute(grant.platform, grant.deviceSerialOrEndpoint, input.action, bound);
      if (!executed.ok) return executed;
      grant.dispatchedActions += 1;
      const after = await input.read(grant.platform, grant.deviceSerialOrEndpoint);
      if (after.ok) {
        const unchanged =
          after.value.foregroundApp === bound.foregroundApp &&
          normalizeControlSignature(after.value.elements) === normalizeControlSignature(bound.elements) &&
          after.value.pixelDigest === bound.pixelDigest;
        grant.unchangedCount = unchanged ? grant.unchangedCount + 1 : 0;
        if (grant.unchangedCount >= PHONE_GRANT_MAX_UNCHANGED_STEPS) grant.pausedForUnchanged = true;
        this.approved.set(input.conversationId, after.value);
      } else {
        // Without a read after the action the next one must observe again.
        this.approved.delete(input.conversationId);
      }
      await this.persist();
      if (!after.ok) return { ok: false, error: `The action ran, but the screen could not be read afterwards: ${after.error}` };
      return { ok: true, observation: after.value, grant: { ...grant } };
    } finally {
      this.busy.delete(input.conversationId);
    }
  }

  /**
   * Grants 15-minute / 40-action phone access (`Allow this chat`) to a local conversation on a
   * local model with web search off, and durably marks the conversation `phoneLocalOnly: true`.
   */
  allowChat(input: {
    conversationId: string;
    sessionId: string;
    platform: PhonePlatform;
    deviceSerialOrEndpoint: string;
    isLocalModel: boolean;
    isRemoteWorkspace?: boolean;
    webSearchEnabled?: boolean;
  }): { ok: true; state: PhoneConversationPolicyState } | { ok: false; error: string } {
    if (!input.isLocalModel) {
      return { ok: false, error: "Allow this chat requires a model running on this Mac." };
    }
    if (input.isRemoteWorkspace) {
      return { ok: false, error: "Phone control is available only for local conversations on this Mac." };
    }
    if (input.webSearchEnabled) {
      return { ok: false, error: "Turn off external web research before granting phone control to this chat." };
    }
    const at = this.now();
    const grant: PhoneChatGrant = {
      conversationId: input.conversationId,
      sessionId: input.sessionId,
      platform: input.platform,
      deviceSerialOrEndpoint: input.deviceSerialOrEndpoint,
      grantedAt: at,
      expiresAt: at + PHONE_GRANT_DURATION_MS,
      dispatchedActions: 0,
      unchangedCount: 0,
      pausedForUnchanged: false,
    };
    const state: PhoneConversationPolicyState = {
      conversationId: input.conversationId,
      phoneLocalOnly: true,
      activeGrant: grant,
    };
    this.conversations.set(input.conversationId, state);
    return { ok: true, state };
  }

  /**
   * Disconnects the phone or revokes the active grant while preserving the durable
   * `phoneLocalOnly: true` restriction so derived phone text can never move to a cloud route.
   */
  disconnectChat(conversationId: string): PhoneConversationPolicyState {
    const existing = this.conversations.get(conversationId);
    const next: PhoneConversationPolicyState = {
      conversationId,
      phoneLocalOnly: existing?.phoneLocalOnly ?? false,
    };
    this.conversations.set(conversationId, next);
    return next;
  }

  /**
   * Forks a conversation: inherits `phoneLocalOnly: true` without inheriting the active device grant.
   */
  forkConversation(sourceConversationId: string, forkedConversationId: string): PhoneConversationPolicyState {
    const source = this.conversations.get(sourceConversationId);
    const forked: PhoneConversationPolicyState = {
      conversationId: forkedConversationId,
      phoneLocalOnly: Boolean(source?.phoneLocalOnly),
    };
    this.conversations.set(forkedConversationId, forked);
    return forked;
  }

  /**
   * Enforces the durable `phoneLocalOnly` boundary on any turn, model switch, handoff, plugin,
   * webhook or cross-chat retrieval.
   */
  checkTurnPolicy(input: PhoneControlGuardCheckInput): { ok: true } | { ok: false; error: string } {
    const state = this.conversations.get(input.conversationId);
    if (!state?.phoneLocalOnly) return { ok: true };
    if (!input.isLocalModel) {
      return {
        ok: false,
        error: "This conversation used Phone control and is permanently locked to local models on this Mac.",
      };
    }
    if (input.isRemoteWorkspace) {
      return {
        ok: false,
        error: "Phone-local conversations cannot hand off or run on remote or external targets.",
      };
    }
    if (input.webSearchEnabled) {
      return {
        ok: false,
        error: "Public web search and external fetches are disabled for phone-local conversations.",
      };
    }
    if (input.pluginsEnabled || input.webhooksEnabled) {
      return {
        ok: false,
        error: "Plugins, observers and outbound webhooks are disabled for phone-local conversations.",
      };
    }
    return { ok: true };
  }

  /** Refuses cross-chat recall/search of any `phoneLocalOnly` conversation from another conversation. */
  canRecallFromConversation(requestingConversationId: string, targetConversationId: string): boolean {
    if (requestingConversationId === targetConversationId) return true;
    const target = this.conversations.get(targetConversationId);
    return !target?.phoneLocalOnly;
  }

  /**
   * Dispatches one approved phone action after verifying the 15-minute / 40-action / 3-unchanged
   * limits and re-reading the screen before and after the action. Returns bounded accessible labels
   * only (never screenshot bytes).
   */
  dispatchAction(input: {
    conversationId: string;
    action: PhoneControlAction;
    approvedObservation: PhoneScreenObservation;
    readLiveObservationBefore: () => PhoneScreenObservation;
    executeOnDevice: (action: PhoneControlAction) => void;
    readLiveObservationAfter: () => PhoneScreenObservation;
  }):
    | {
        ok: true;
        dispatchedActions: number;
        pausedForUnchanged: boolean;
        accessibleSummary: Array<{ id: string; role: string; label: string; bounds: { x: number; y: number; width: number; height: number } }>;
      }
    | { ok: false; error: string } {
    const state = this.conversations.get(input.conversationId);
    const grant = state?.activeGrant;
    if (!grant) {
      return { ok: false, error: "No active phone control grant for this conversation." };
    }
    const at = this.now();
    if (at >= grant.expiresAt) {
      delete state.activeGrant;
      return { ok: false, error: "Phone control grant expired after 15 minutes." };
    }
    if (grant.pausedForUnchanged) {
      return { ok: false, error: "Phone control is paused after three actions with no screen change." };
    }
    if (grant.dispatchedActions >= PHONE_GRANT_MAX_ACTIONS) {
      return { ok: false, error: "Phone control reached the 40-action session limit." };
    }

    const beforeObs = input.readLiveObservationBefore();
    const precheck = verifyPhoneActionPreconditions({
      action: input.action,
      approvedObservation: input.approvedObservation,
      liveObservation: beforeObs,
      now: at,
    });
    if (!precheck.ok) return precheck;

    input.executeOnDevice(input.action);
    grant.dispatchedActions += 1;

    const afterObs = input.readLiveObservationAfter();
    const sameSemantics =
      afterObs.foregroundApp === beforeObs.foregroundApp &&
      normalizeControlSignature(afterObs.elements) === normalizeControlSignature(beforeObs.elements) &&
      afterObs.pixelDigest === beforeObs.pixelDigest;
    if (sameSemantics) {
      grant.unchangedCount += 1;
      if (grant.unchangedCount >= PHONE_GRANT_MAX_UNCHANGED_STEPS) {
        grant.pausedForUnchanged = true;
      }
    } else {
      grant.unchangedCount = 0;
    }

    return {
      ok: true,
      dispatchedActions: grant.dispatchedActions,
      pausedForUnchanged: grant.pausedForUnchanged,
      accessibleSummary: afterObs.elements.map((e) => ({
        id: e.id,
        role: e.role,
        label: e.label,
        bounds: e.bounds,
      })),
    };
  }
}
