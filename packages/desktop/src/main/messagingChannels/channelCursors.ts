// The saved WeChat getupdates cursor of each channel (specs/messaging-channels.md, "WeChat and
// Feishu", row 1620): a WeChat connector resumes from it after a restart, so a delivered message
// is never replayed. A position, not a credential; kept in the channel file next to the links.
// Pure helpers over the controller's data. Electron-free.
import type { MessagingChannelConfig } from "@orvlet/shared/messaging-channels";
import type { ChannelConnectorState } from "./channelFactory.js";
import { MESSAGING_CHANNELS_MAX_CURSOR_CHARS, type ChannelsData } from "./channelsStore.js";

/** The state a channel's connector starts from: the saved cursor and how to save a new one. */
export function connectorStateFor(
  channel: MessagingChannelConfig,
  data: ChannelsData,
  save: (cursor: string) => Promise<void>,
): ChannelConnectorState {
  if (channel.platform !== "wechat") return {};
  const cursor = data.cursors?.[channel.id];
  return { ...(cursor ? { cursor } : {}), saveCursor: save };
}

/** The data with this channel's cursor replaced, or null when it must not be saved. */
export function withCursor(data: ChannelsData, channelId: string, cursor: string): ChannelsData | null {
  if (!cursor || cursor.length > MESSAGING_CHANNELS_MAX_CURSOR_CHARS) return null;
  if (!data.channels.some((channel) => channel.id === channelId)) return null;
  return { ...data, cursors: { ...data.cursors, [channelId]: cursor } };
}

/** The cursors without this channel's (a removed channel or a new WeChat login). */
export function withoutCursor(data: ChannelsData, channelId: string): Record<string, string> {
  const { [channelId]: _dropped, ...rest } = data.cursors ?? {};
  return rest;
}
