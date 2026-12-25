// Which connector a channel uses, and the test-only API base URL (specs/messaging-channels.md,
// "Connectors"). Electron-free.
import type { MessagingPlatform } from "@orvlet/shared/messaging-channels";
import { isLoopbackHost, type ChannelConnector } from "./channelConnector.js";
import type { ChannelTokens } from "./channelsStore.js";
import { DiscordConnector } from "./discordConnector.js";
import { FeishuConnector } from "./feishuConnector.js";
import { SlackConnector } from "./slackConnector.js";
import { TeamsConnector } from "./teamsConnector.js";
import { TelegramConnector } from "./telegramConnector.js";
import { acceptWechatBaseUrl, WechatConnector } from "./wechatConnector.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export const TEST_API_BASE_URL_ENV = "ORVLET_MESSAGING_CHANNELS_TEST_API_BASE_URL";
/** The Teams listener port under the loopback test override (default 0, an ephemeral port). */
export const TEST_TEAMS_PORT_ENV = "ORVLET_MESSAGING_CHANNELS_TEST_TEAMS_PORT";

function testTeamsPort(): number {
  const value = Number(process.env[TEST_TEAMS_PORT_ENV] ?? "0");
  return Number.isInteger(value) && value >= 0 && value <= 65_535 ? value : 0;
}

/**
 * The test-only API base URL: honored only for `http:` on a loopback address, so a token can never
 * be sent to another host through it. Anything else is ignored.
 */
export function resolveTestApiBaseUrl(value: string | undefined, logger: Logger): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol === "http:" && isLoopbackHost(url.hostname) && !url.username && !url.password) {
      logger.warn("[messaging-channels] using the loopback test API server");
      return url.toString().replace(/\/+$/u, "");
    }
  } catch {
    // Ignored below.
  }
  logger.warn(`[messaging-channels] ignoring ${TEST_API_BASE_URL_ENV}: only http://127.0.0.1 is accepted`);
  return null;
}

/** Per-channel state a connector resumes from (row 1620: the WeChat getupdates cursor). */
export interface ChannelConnectorState {
  cursor?: string;
  saveCursor?: (cursor: string) => Promise<void>;
}

export function createChannelConnector(
  platform: MessagingPlatform,
  tokens: ChannelTokens,
  testBase: string | null,
  state: ChannelConnectorState = {},
): ChannelConnector {
  const test = testBase ? { apiBaseUrl: `${testBase}/${platform}`, allowLoopbackGateway: true } : {};
  switch (platform) {
    case "telegram":
      return new TelegramConnector({ botToken: tokens.botToken, ...test });
    case "slack":
      return new SlackConnector({ botToken: tokens.botToken, appToken: tokens.appToken ?? "", ...test });
    case "discord":
      return new DiscordConnector({ botToken: tokens.botToken, ...test });
    case "teams":
      return new TeamsConnector({
        clientSecret: tokens.botToken,
        appIdentity: tokens.appToken ?? "",
        ...test,
        ...(testBase ? { listenPort: testTeamsPort() } : {}),
      });
    case "wechat": {
      // The login's message host is re-checked here, so a stored value cannot widen the hosts.
      const baseUrl = acceptWechatBaseUrl(tokens.baseUrl, Boolean(testBase));
      return new WechatConnector({
        botToken: tokens.botToken,
        ...test,
        ...(baseUrl ? { baseUrl } : {}),
        ...(tokens.accountId ? { accountId: tokens.accountId } : {}),
        ...(state.cursor ? { cursor: state.cursor } : {}),
        ...(state.saveCursor ? { onCursor: state.saveCursor } : {}),
      });
    }
    case "feishu":
      return new FeishuConnector({ appSecret: tokens.botToken, appId: tokens.appToken ?? "", ...test });
  }
}
