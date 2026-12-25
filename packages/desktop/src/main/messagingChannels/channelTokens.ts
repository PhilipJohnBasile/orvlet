// Settings-command errors and the per-platform token checks of messaging channels
// (specs/messaging-channels.md, "Settings", "WeChat and Feishu"). Pure; tokens are only checked,
// never logged or returned in a message. Electron-free.
import { messagingPlatformUsesLogin, type MessagingPlatform } from "@orvlet/shared/messaging-channels";
import type { ChannelTokens } from "./channelsStore.js";

/** A refusal whose message is shown to the user as is. */
export class CommandError extends Error {}

/** The tokens a channel is saved with; null for WeChat, whose token comes from the QR login. */
export function checkTokens(platform: MessagingPlatform, input: { botToken?: string | undefined; appToken?: string | undefined }): ChannelTokens | null {
  if (messagingPlatformUsesLogin(platform)) {
    if (input.botToken || input.appToken) throw new CommandError("A WeChat channel has no token to paste. Save it, then Log in with WeChat.");
    return null;
  }
  if (!input.botToken) throw new CommandError("A token is required.");
  if (platform === "feishu") {
    if (!input.appToken || !/^[A-Za-z0-9_-]{3,128}$/u.test(input.appToken)) throw new CommandError("Feishu also needs the App ID of your self-built app (for example cli_a1b2c3).");
    return { botToken: input.botToken, appToken: input.appToken };
  }
  if (platform === "slack") {
    if (!input.botToken.startsWith("xoxb-")) throw new CommandError("A Slack bot token starts with xoxb-.");
    if (!input.appToken?.startsWith("xapp-")) throw new CommandError("Slack also needs the app-level token (starts with xapp-) for Socket Mode.");
    return { botToken: input.botToken, appToken: input.appToken };
  }
  if (platform === "teams") {
    // The client secret is opaque; the App ID is a GUID, optionally followed by /<tenant id>.
    const guid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
    if (!input.appToken || !new RegExp(`^${guid}(/[A-Za-z0-9.-]{1,128})?$`, "u").test(input.appToken)) {
      throw new CommandError("Teams also needs the Microsoft App ID (a GUID, or <app id>/<tenant id> for a single-tenant bot).");
    }
    return { botToken: input.botToken, appToken: input.appToken };
  }
  if (platform === "telegram" && !/^\d+:[A-Za-z0-9_-]{20,}$/u.test(input.botToken)) {
    throw new CommandError("This does not look like a Telegram bot token (digits, a colon, then letters and digits).");
  }
  return { botToken: input.botToken };
}

/** The tokens a pasted-token command (`setToken`) saves; a WeChat channel takes its token only from the login. */
export function checkPastedTokens(platform: MessagingPlatform, input: { botToken?: string | undefined; appToken?: string | undefined }): ChannelTokens {
  if (messagingPlatformUsesLogin(platform)) throw new CommandError("A WeChat channel gets its token from Log in with WeChat.");
  const tokens = checkTokens(platform, input);
  if (!tokens) throw new CommandError("A token is required.");
  return tokens;
}

/** A QR login is offered only for WeChat, and only while the channel file can be written. */
export function assertCanLogIn(platform: MessagingPlatform, writable: boolean): void {
  if (!messagingPlatformUsesLogin(platform)) throw new CommandError("Only a WeChat channel logs in with a QR code.");
  if (!writable) throw new CommandError("The messaging channels file could not be read, so it is not changed.");
}
