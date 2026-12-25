// Mail polling and Slack event delivery for automation triggers. The enclosing scheduler monitor
// remains the single owner of claiming and dispatching event runs.
import {
  APPLE_DATA_HELPER_PATH_ENV,
  MCP_EVENT_SEEN_LIMIT,
  parseAutomationSlackChannelMessageEvent,
  type AutomationSlackChannelMessageEvent,
  type OrvletAutomation,
  type OrvletAutomationEventActivity,
  type OrvletAutomationEventState,
} from "@orvlet/shared";
import {
  automationMailEventId,
  automationMailMessageContext,
  automationSlackAuthorAllowed,
  automationSlackEventId,
  automationSlackMessageContext,
  matchesAutomationMailMessage,
  matchesAutomationSlackChannelAndText,
  type AutomationMailMessage,
  type AutomationSlackMessage,
} from "#src/session/automationMessageEvent.js";
import {
  createAutomationAppleMailSource,
  type AutomationAppleMailSource,
} from "#src/session/automationAppleMailSource.js";

export interface AutomationMessageEventEntry {
  automation: OrvletAutomation;
  eventState: OrvletAutomationEventState;
  running: boolean;
}

export interface AutomationMessageEventFire {
  automation: OrvletAutomation;
  trigger: "mail-message" | "slack-channel-message";
  context: string;
  summary: string;
}

interface StatePort {
  setEventState(automationId: string, state: OrvletAutomationEventState): Promise<void>;
  setEventError(automationId: string, error: string | null): Promise<void>;
  isRunning(automationId: string): Promise<boolean>;
}

export interface AutomationMessageEventMonitorOptions {
  state: StatePort;
  onFire: (fire: AutomationMessageEventFire) => Promise<boolean | void>;
  now: () => number;
  reportError: (automationId: string, error: string | null) => Promise<void>;
  log: (level: "info" | "warn", message: string) => void;
  mailSource?: AutomationAppleMailSource | null;
}

export interface AutomationMessageEventMonitor {
  sync(entries: readonly AutomationMessageEventEntry[]): Promise<void>;
  handleSlackChannelMessage(event: unknown): Promise<void>;
  dispose(): void;
}

export function createAutomationMessageEventMonitor(
  options: AutomationMessageEventMonitorOptions,
): AutomationMessageEventMonitor {
  const mailSource = options.mailSource === undefined
    ? createAutomationAppleMailSource(process.env[APPLE_DATA_HELPER_PATH_ENV])
    : options.mailSource;
  const mailEntries = new Map<string, AutomationMessageEventEntry>();
  const slackEntries = new Map<string, { item: AutomationMessageEventEntry; key: string; baselineAt: number }>();
  const lastMailPollAt = new Map<string, number>();
  let slackQueue = Promise.resolve();
  let disposed = false;

  function eventActivity(
    state: OrvletAutomationEventState,
    event: { at: number; author: string; instruction: string; status: "started" | "ignored"; reason?: string },
  ): OrvletAutomationEventActivity[] {
    return [
      { ...event, number: 0 },
      ...(state.activity ?? []).filter((item) => item.at !== event.at || item.instruction !== event.instruction),
    ].slice(0, 50);
  }

  function stateWithSeenIds(
    state: OrvletAutomationEventState,
    ids: readonly string[],
    activity?: OrvletAutomationEventActivity[],
  ): OrvletAutomationEventState {
    return {
      ...state,
      observedAt: options.now(),
      seenEventIds: [...new Set([...ids, ...(state.seenEventIds ?? [])])].slice(0, MCP_EVENT_SEEN_LIMIT),
      ...(activity ? { activity } : {}),
    };
  }

  async function saveState(entry: AutomationMessageEventEntry, state: OrvletAutomationEventState): Promise<void> {
    await options.state.setEventState(entry.automation.automationId, state);
    entry.eventState = state;
    const mailEntry = mailEntries.get(entry.automation.automationId);
    if (mailEntry) mailEntry.eventState = state;
    const slackEntry = slackEntries.get(entry.automation.automationId);
    if (slackEntry) slackEntry.item.eventState = state;
  }

  async function pollMail(entry: AutomationMessageEventEntry): Promise<void> {
    const trigger = entry.automation.eventTrigger;
    if (trigger?.kind !== "mail-message") return;
    if (!mailSource) {
      await options.reportError(entry.automation.automationId, "The Apple Data helper is unavailable. Build or restore the helper to use Mail triggers.");
      return;
    }
    try {
      const messages = (await mailSource.listInbox(50)).sort(
        (left, right) => left.receivedAt - right.receivedAt || left.id.localeCompare(right.id),
      );
      await options.reportError(entry.automation.automationId, null);
      const seen = entry.eventState.seenEventIds ?? [];
      if (entry.eventState.observedAt === undefined && seen.length === 0) {
        const baseline = messages.map((message) => automationMailEventId(message));
        await saveState(entry, stateWithSeenIds(entry.eventState, baseline));
        return;
      }

      const additions: string[] = [];
      for (const summary of messages) {
        const eventId = automationMailEventId(summary);
        if (seen.includes(eventId)) continue;
        if (!matchesAutomationMailMessage(trigger, summary)) {
          additions.push(eventId);
          continue;
        }
        const alreadyRunning = await options.state.isRunning(entry.automation.automationId);
        if (alreadyRunning) {
          if (additions.length > 0) await saveState(entry, stateWithSeenIds(entry.eventState, additions));
          return;
        }
        const full = await mailSource.readMessage(summary.id);
        const message: AutomationMailMessage = { ...summary, ...full };
        const started = (await options.onFire({
          automation: entry.automation,
          trigger: "mail-message",
          context: automationMailMessageContext(message),
          summary: "Matching Inbox message",
        })) !== false;
        if (!started) {
          if (additions.length > 0) await saveState(entry, stateWithSeenIds(entry.eventState, additions));
          return;
        }
        additions.push(eventId);
        const activity = eventActivity(entry.eventState, {
          at: options.now(),
          author: "Mail",
          instruction: "Matching Inbox message",
          status: "started",
        });
        await saveState(entry, stateWithSeenIds(entry.eventState, additions, activity));
        // Later matches remain unmarked and are considered on the next configured poll.
        return;
      }
      if (additions.length > 0) await saveState(entry, stateWithSeenIds(entry.eventState, additions));
    } catch {
      options.log("warn", `Mail trigger poll failed automation=${entry.automation.automationId}`);
      await options.reportError(entry.automation.automationId, "Mail could not be checked. Check Mail Automation access in Settings → Privacy & Security.");
    }
  }

  async function deliverSlack(event: AutomationSlackChannelMessageEvent): Promise<void> {
    for (const [automationId, subscription] of slackEntries) {
      const { item, baselineAt } = subscription;
      const trigger = item.automation.eventTrigger;
      if (trigger?.kind !== "slack-channel-message" || event.sentAt <= baselineAt) continue;
      const message: AutomationSlackMessage = {
        channelId: event.channelId,
        senderId: event.senderId,
        sentAt: event.sentAt,
        providerMessageId: event.messageId,
        text: event.text,
        senderAllowed: event.senderAllowed,
      };
      const eventId = automationSlackEventId(message);
      if (item.eventState.seenEventIds?.includes(eventId)) continue;
      if (!matchesAutomationSlackChannelAndText(trigger, message)) {
        await saveState(item, stateWithSeenIds(item.eventState, [eventId]));
        continue;
      }
      if (!automationSlackAuthorAllowed(trigger, message)) {
        // A matching post by someone who may not start this automation: recorded, never started.
        const activity = eventActivity(item.eventState, {
          at: options.now(),
          author: "Slack",
          instruction: "Matching Slack channel post",
          status: "ignored",
          reason: trigger.authorId ? "The author is not the one this trigger allows." : "The author is not an allowed sender of this Slack channel.",
        });
        await saveState(item, stateWithSeenIds(item.eventState, [eventId], activity));
        continue;
      }
      const alreadyRunning = await options.state.isRunning(automationId);
      const started = !alreadyRunning && (await options.onFire({
        automation: item.automation,
        trigger: "slack-channel-message",
        context: automationSlackMessageContext(message),
        summary: `Matching Slack post in ${message.channelId}`,
      })) !== false;
      const activity = eventActivity(item.eventState, {
        at: options.now(),
        author: "Slack",
        instruction: "Matching Slack channel post",
        status: started ? "started" : "ignored",
        ...(!started ? { reason: "Automation already has a run in progress." } : {}),
      });
      await saveState(item, stateWithSeenIds(item.eventState, [eventId], activity));
    }
  }

  return {
    async sync(entries) {
      if (disposed) return;
      const activeMail = new Set<string>();
      const activeSlack = new Set<string>();
      for (const item of entries) {
        const id = item.automation.automationId;
        const trigger = item.automation.eventTrigger;
        if (trigger?.kind === "mail-message") {
          activeMail.add(id);
          mailEntries.set(id, item);
        } else if (trigger?.kind === "slack-channel-message") {
          activeSlack.add(id);
          const key = JSON.stringify(trigger);
          const prior = slackEntries.get(id);
          slackEntries.set(id, { item, key, baselineAt: prior?.key === key ? prior.baselineAt : options.now() });
        }
      }
      for (const id of mailEntries.keys()) if (!activeMail.has(id)) mailEntries.delete(id);
      for (const id of slackEntries.keys()) if (!activeSlack.has(id)) slackEntries.delete(id);
      for (const id of lastMailPollAt.keys()) if (!activeMail.has(id)) lastMailPollAt.delete(id);
      if (activeMail.size === 0) mailSource?.close();

      for (const [id, item] of mailEntries) {
        const trigger = item.automation.eventTrigger;
        if (trigger?.kind !== "mail-message") continue;
        const last = lastMailPollAt.get(id);
        if (last !== undefined && options.now() - last < trigger.pollSeconds * 1_000) continue;
        lastMailPollAt.set(id, options.now());
        await pollMail(item);
      }
    },
    handleSlackChannelMessage(value) {
      const event = parseAutomationSlackChannelMessageEvent(value);
      if (!event) {
        options.log("warn", "ignored malformed Slack channel message from Main");
        return Promise.resolve();
      }
      const delivery = slackQueue.then(() => deliverSlack(event));
      slackQueue = delivery.catch(() => options.log("warn", "Slack channel trigger delivery failed"));
      return delivery;
    },
    dispose() {
      disposed = true;
      mailSource?.close();
      mailEntries.clear();
      slackEntries.clear();
      lastMailPollAt.clear();
    },
  };
}
