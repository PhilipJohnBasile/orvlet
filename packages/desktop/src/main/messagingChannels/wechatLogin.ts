// One WeChat QR login for a channel (specs/messaging-channels.md, "WeChat and Feishu", row 1620):
// request a code, publish the link Settings draws as a QR code, long-poll the status until it is
// confirmed, expired, cancelled or 8 minutes pass. Nothing retries; a new login is the owner's
// explicit action. The bot token goes only to `onConfirmed` (for the sealed store) and never into
// the published state or a log. Electron-free.
import { randomInt } from "node:crypto";
import { createWechatIlinkClient, runWechatQrLogin, type WechatLoginResult } from "@orvlet/services/bot-channel";
import { WECHAT_ILINK_BASE_URL } from "@orvlet/shared/bot-channel-wechat";
import type { MessagingChannelLogin } from "@orvlet/shared/messaging-channels";
import { acceptWechatBaseUrl, acceptWechatRedirectHost, WECHAT_CHANNEL_VERSION } from "./wechatConnector.js";

export const WECHAT_LOGIN_TIMEOUT_MS = 8 * 60_000;

export interface WechatLoginConfirmed {
  botToken: string;
  accountId: string;
  baseUrl: string | undefined;
  ownerUserId: string | undefined;
}

export interface WechatLoginOptions {
  /** The QR login host (`<test base>/wechat` under the loopback test override). */
  apiBaseUrl?: string;
  allowLoopback: boolean;
  fetch?: typeof fetch;
  now?: () => number;
  /** Poll spacing after a non-blocking status answer (tests use less). */
  pollSpacingMs?: number;
  longPollTimeoutMs?: number;
  onChange(state: MessagingChannelLogin): void;
  onConfirmed(result: WechatLoginConfirmed): Promise<void>;
}

const FAILURE_TEXT: Record<Exclude<WechatLoginResult, { ok: true }>["reason"], string> = {
  expired: "The login code expired. Start the login again.",
  timeout: "The login took too long. Start it again.",
  "already-bound": "This WeChat account is already linked to another bot.",
  "verify-code-blocked": "WeChat blocked the login after a verification code. Try again later.",
  cancelled: "The login was cancelled.",
  incomplete: "WeChat confirmed the login without a bot token. Start the login again.",
};

export class WechatLogin {
  private readonly controller = new AbortController();
  private current: MessagingChannelLogin;
  readonly done: Promise<void>;

  constructor(private readonly options: WechatLoginOptions) {
    const now = options.now ?? Date.now;
    this.current = { status: "requesting", expiresAt: now() + WECHAT_LOGIN_TIMEOUT_MS };
    this.done = this.run(now);
  }

  get state(): MessagingChannelLogin {
    return this.current;
  }

  get active(): boolean {
    return this.current.status === "requesting" || this.current.status === "waiting" || this.current.status === "scanned";
  }

  cancel(): void {
    if (!this.active) return;
    this.controller.abort();
    this.set({ status: "cancelled", message: FAILURE_TEXT.cancelled });
  }

  private set(change: Partial<MessagingChannelLogin> & { status: MessagingChannelLogin["status"] }): void {
    // Once ended (confirmed, failed, cancelled), a late poll answer changes nothing.
    if (!this.active) return;
    const next: MessagingChannelLogin = { ...this.current, ...change };
    if (next.status === "confirmed" || next.status === "expired" || next.status === "failed" || next.status === "cancelled") delete next.qrText;
    this.current = next;
    this.options.onChange(next);
  }

  private async run(now: () => number): Promise<void> {
    const fetchImpl = this.options.fetch ?? fetch;
    const client = createWechatIlinkClient({
      fetch: (input, init) => fetchImpl(input, init),
      baseUrl: this.options.apiBaseUrl ?? WECHAT_ILINK_BASE_URL,
      channelVersion: WECHAT_CHANNEL_VERSION,
      randomUint32: () => randomInt(0, 0x1_0000_0000),
      ...(this.options.longPollTimeoutMs ? { longPollTimeoutMs: this.options.longPollTimeoutMs } : {}),
    });
    let result: WechatLoginResult;
    try {
      result = await runWechatQrLogin({
        client,
        onQr: (qrText) => this.set({ status: "waiting", qrText: qrText.slice(0, 2_048) }),
        onStatus: (status) => {
          if (status === "scaned") this.set({ status: "scanned" });
        },
        // No verification-code entry is offered: `need_verifycode` ends the attempt.
        requestVerifyCode: async () => undefined,
        allowRedirectHost: (host) => acceptWechatRedirectHost(host, this.options.allowLoopback),
        timeoutMs: Math.max(0, this.current.expiresAt - now()),
        pollSpacingMs: this.options.pollSpacingMs ?? 1_000,
        now,
        signal: this.controller.signal,
      });
    } catch {
      if (this.controller.signal.aborted) return;
      this.set({ status: "failed", message: "WeChat could not be reached for the login." });
      return;
    }
    if (this.controller.signal.aborted) return;
    if (!result.ok) {
      this.set({ status: result.reason === "expired" ? "expired" : "failed", message: FAILURE_TEXT[result.reason] });
      return;
    }
    try {
      await this.options.onConfirmed({
        botToken: result.botToken,
        accountId: result.botId,
        baseUrl: acceptWechatBaseUrl(result.baseUrl, this.options.allowLoopback),
        ownerUserId: result.ownerUserId,
      });
    } catch (error) {
      this.set({ status: "failed", message: error instanceof Error && error.message.length < 200 ? error.message : "Orvlet could not save the login. Is the keychain available?" });
      return;
    }
    this.set({ status: "confirmed", message: "Logged in. Turn the channel on to start receiving messages." });
  }
}

/** What a controller lends a channel's login (row 1620). */
export interface WechatChannelLoginHost {
  options: Pick<WechatLoginOptions, "apiBaseUrl" | "allowLoopback" | "fetch" | "pollSpacingMs" | "longPollTimeoutMs">;
  now: () => number;
  emit: () => void;
  /** Seals the token; rejects when the channel is gone or the keychain fails. */
  saveTokens: (tokens: { botToken: string; accountId: string; baseUrl?: string }) => Promise<void>;
  /** Allows the WeChat user who scanned (the owner's own action on the Mac). */
  allowOwner: (userId: string) => Promise<void>;
  restart: () => Promise<void>;
  log: (message: string) => void;
}

/** Starts a channel's QR login: a confirmed login seals the token, allows the scanner and restarts the channel. */
export function startWechatChannelLogin(host: WechatChannelLoginHost): WechatLogin {
  const login = new WechatLogin({
    ...host.options,
    now: host.now,
    onChange: host.emit,
    onConfirmed: async (result) => {
      await host.saveTokens({ botToken: result.botToken, accountId: result.accountId, ...(result.baseUrl ? { baseUrl: result.baseUrl } : {}) });
      host.log("WeChat login confirmed");
      if (result.ownerUserId) {
        await host.allowOwner(result.ownerUserId).catch((error: unknown) => {
          host.log(`the scanning user could not be allowed: ${error instanceof Error ? error.message : "error"}`);
        });
      }
      await host.restart();
    },
  });
  host.log("WeChat login started");
  return login;
}
