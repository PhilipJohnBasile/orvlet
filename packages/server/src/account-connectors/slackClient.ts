// Slack Web API for the account connectors (specs/account-connectors.md): the user's own Slack app
// token, the channels the user picked, `auth.test`, `conversations.info`, `conversations.history`
// and `chat.postMessage`. Every answer is bounded and checked; nothing is retried.
import type { AccountSlackMessage } from "@orvlet/shared/account-connectors";
import { accountError, withUncertainWriteOutcome } from "./accountErrors.js";
import { arrayField, boundedRequest, failureForStatus, optionalString, parseJsonObject, recordItem, stringField, type BoundedHttpOptions } from "./boundedHttp.js";

export const SLACK_API_BASE_URL = "https://slack.com/api";

export interface SlackClientOptions {
  fetch: typeof fetch;
  signal: AbortSignal;
  token: string;
  /** `https://slack.com/api` or the test base's `/slack`. */
  baseUrl?: string;
}

export interface SlackIdentity {
  team: string;
  user: string;
  teamId: string;
  userId: string;
}

const AUTH_ERRORS = new Set(["invalid_auth", "token_revoked", "account_inactive", "not_authed", "token_expired"]);
const SCOPE_ERRORS = new Set(["missing_scope", "not_in_channel", "not_allowed_token_type", "restricted_action", "ekm_access_denied"]);
const NOT_FOUND_ERRORS = new Set(["channel_not_found", "message_not_found"]);

/** Slack's message text escaping: `&`, `<` and `>` so posted text cannot form mentions or links. */
export function escapeSlackText(text: string): string {
  return text.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

export class SlackClient {
  private readonly base: string;
  private readonly http: BoundedHttpOptions;

  constructor(private readonly options: SlackClientOptions) {
    this.base = (options.baseUrl ?? SLACK_API_BASE_URL).replace(/\/+$/u, "");
    this.http = { fetch: options.fetch, signal: options.signal, origin: new URL(this.base).origin };
  }

  private async call(method: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    const response = await boundedRequest(this.http, `${this.base}/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.options.token}`,
        "content-type": "application/x-www-form-urlencoded; charset=utf-8",
      },
      body: new URLSearchParams(params).toString(),
    });
    if (response.status !== 200) failureForStatus(response.status, "Slack", response.body.toString("utf8"));
    const body = parseJsonObject(response.body, `Slack ${method}`);
    if (body.ok === true) return body;
    const error = optionalString(body.error) ?? "unknown_error";
    if (AUTH_ERRORS.has(error)) throw accountError("auth", `Slack rejected the saved token (${error}).`);
    if (SCOPE_ERRORS.has(error)) throw accountError("scope", `Slack refused ${method} for missing permission (${error}).`);
    if (NOT_FOUND_ERRORS.has(error)) throw accountError("notFound", `Slack has no such channel or message (${error}).`);
    if (body.ok === false) throw accountError("network", `Slack refused ${method}: ${error}.`, { outcomeUncertain: false });
    throw accountError("malformed", `Slack ${method} answered without an "ok" field; nothing from it was used.`);
  }

  async authTest(): Promise<SlackIdentity> {
    const body = await this.call("auth.test", {});
    return {
      team: stringField(body, "team", "Slack auth.test"),
      user: stringField(body, "user", "Slack auth.test"),
      teamId: stringField(body, "team_id", "Slack auth.test"),
      userId: stringField(body, "user_id", "Slack auth.test"),
    };
  }

  async channelName(channel: string): Promise<string> {
    const body = await this.call("conversations.info", { channel });
    return stringField(recordItem(body.channel, "Slack conversations.info"), "name", "Slack conversations.info");
  }

  /** Newest first, as Slack returns them. */
  async history(channel: string, limit: number): Promise<AccountSlackMessage[]> {
    const body = await this.call("conversations.history", { channel, limit: String(limit) });
    const messages: AccountSlackMessage[] = [];
    for (const raw of arrayField(body, "messages", "Slack conversations.history").slice(0, limit)) {
      const item = recordItem(raw, "Slack conversations.history");
      messages.push({
        ts: stringField(item, "ts", "a Slack message").slice(0, 32),
        author: (optionalString(item.user) ?? optionalString(item.bot_id) ?? optionalString(item.username) ?? "unknown").slice(0, 64),
        text: (optionalString(item.text) ?? "").slice(0, 40_000),
      });
    }
    return messages;
  }

  async post(channel: string, text: string): Promise<{ ts: string; channel: string }> {
    return withUncertainWriteOutcome(async () => {
      const body = await this.call("chat.postMessage", { channel, text: escapeSlackText(text) });
      return { ts: stringField(body, "ts", "Slack chat.postMessage").slice(0, 32), channel: stringField(body, "channel", "Slack chat.postMessage") };
    });
  }
}
