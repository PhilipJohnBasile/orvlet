import {
  BROWSER_PAGE_LOG_CAPACITY,
  BROWSER_PAGE_LOG_DEFAULT_LIMIT,
  BROWSER_RESPONSE_BODY_MAX_CHARS,
  BROWSER_RESPONSE_BODY_TAB_BUDGET_BYTES,
  browserConsoleLevelAtLeast,
  isTextualMimeType,
  matchesBrowserUrlPattern,
  redactBrowserHeaders,
  stripBrowserUrlCredentials,
  type BrowserCommand,
  type BrowserCommandResult,
  type BrowserConsoleLevel,
  type BrowserConsoleMessage,
  type BrowserConsoleMessagesOptions,
  type BrowserNetworkRequest,
  type BrowserNetworkRequestsOptions,
  type BrowserResponseBody,
} from "@orvlet/shared";

/**
 * Per-tab console and network recorder (specs/browser-use.md, "Console and network logs").
 * One instance belongs to one browser tab in Main; it is memory-only and bounded. Console entries
 * come from the tab's console stream, requests from CDP `Network.*` events; text bodies of the
 * responses an agent usually needs are fetched when they finish so they outlive the CDP session.
 */

/** Reads a finished response body over the CDP session that saw the request. */
export type BrowserResponseBodyFetcher = (
  cdpRequestId: string,
) => Promise<{ body: string; base64Encoded: boolean }>;

interface RequestEntry {
  record: BrowserNetworkRequest;
  cdpRequestId: string;
  startedMonotonic?: number;
  body?: { text: string; size: number; truncated: boolean; bytes: number };
  bodyFetch?: Promise<void>;
}

export type BrowserResponseBodyLookup =
  | { ok: true; responseBody: BrowserResponseBody }
  | { ok: false; message: string };

const RETAINED_BODY_TYPES = new Set(["Document", "XHR", "Fetch"]);
const BODY_FETCH_WAIT_MS = 2_000;

export function normalizeBrowserConsoleLevel(level: unknown): BrowserConsoleLevel {
  if (level === "error" || level === 3) return "error";
  if (level === "warning" || level === "warn" || level === 2) return "warning";
  if (level === "debug" || level === "verbose" || level === 0) return "debug";
  return "info";
}

function limitOf(limit: number | undefined): number {
  return typeof limit === "number" && Number.isInteger(limit) && limit > 0
    ? limit
    : BROWSER_PAGE_LOG_DEFAULT_LIMIT;
}

function newest<T>(items: T[], limit: number | undefined): T[] {
  const max = limitOf(limit);
  return items.length > max ? items.slice(items.length - max) : items;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export class BrowserPageLogStore {
  private readonly console: BrowserConsoleMessage[] = [];
  private readonly requests: RequestEntry[] = [];
  private readonly byCdpId = new Map<string, RequestEntry>();
  private readonly byRequestId = new Map<string, RequestEntry>();
  private nextConsoleId = 1;
  private retainedBodyBytes = 0;
  private redirectCounter = 0;

  constructor(
    private readonly options: {
      now?: () => number;
      capacity?: number;
      bodyBudgetBytes?: number;
      bodyMaxChars?: number;
    } = {},
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private get capacity(): number {
    return this.options.capacity ?? BROWSER_PAGE_LOG_CAPACITY;
  }

  recordConsole(entry: {
    level: unknown;
    text: unknown;
    url?: unknown;
    lineNumber?: unknown;
  }): void {
    const url = asString(entry.url);
    const lineNumber = asNumber(entry.lineNumber);
    this.console.push({
      id: this.nextConsoleId++,
      timestamp: this.now(),
      level: normalizeBrowserConsoleLevel(entry.level),
      text: typeof entry.text === "string" ? entry.text : String(entry.text ?? ""),
      ...(url ? { url: stripBrowserUrlCredentials(url) } : {}),
      ...(lineNumber !== undefined ? { lineNumber: Math.trunc(lineNumber) } : {}),
    });
    if (this.console.length > this.capacity)
      this.console.splice(0, this.console.length - this.capacity);
  }

  /** Feeds one CDP event; `fetchBody` is used to keep text bodies of finished responses. */
  handleCdpEvent(method: string, params: unknown, fetchBody?: BrowserResponseBodyFetcher): void {
    const data = asRecord(params);
    const cdpRequestId = asString(data.requestId);
    if (!cdpRequestId) return;
    switch (method) {
      case "Network.requestWillBeSent":
        this.onRequestWillBeSent(cdpRequestId, data);
        return;
      case "Network.requestWillBeSentExtraInfo": {
        const entry = this.byCdpId.get(cdpRequestId);
        const headers = redactBrowserHeaders(asRecord(data.headers));
        if (entry && headers) entry.record.requestHeaders = headers;
        return;
      }
      case "Network.responseReceived":
        this.onResponseReceived(cdpRequestId, data);
        return;
      case "Network.responseReceivedExtraInfo": {
        const entry = this.byCdpId.get(cdpRequestId);
        const headers = redactBrowserHeaders(asRecord(data.headers));
        if (entry && headers) entry.record.responseHeaders = headers;
        return;
      }
      case "Network.loadingFinished":
        this.onLoadingFinished(cdpRequestId, data, fetchBody);
        return;
      case "Network.loadingFailed":
        this.onLoadingFailed(cdpRequestId, data);
        return;
      default:
        return;
    }
  }

  private onRequestWillBeSent(cdpRequestId: string, data: Record<string, unknown>): void {
    const request = asRecord(data.request);
    const previous = this.byCdpId.get(cdpRequestId);
    if (previous && data.redirectResponse) {
      // A redirect reuses the CDP id: close the previous hop under its own id.
      const redirect = asRecord(data.redirectResponse);
      this.applyResponse(previous, redirect);
      this.byRequestId.delete(previous.record.requestId);
      previous.record.requestId = `${cdpRequestId}:redirect-${++this.redirectCounter}`;
      this.byRequestId.set(previous.record.requestId, previous);
      this.byCdpId.delete(cdpRequestId);
    }
    const wallTime = asNumber(data.wallTime);
    const requestHeaders = redactBrowserHeaders(asRecord(request.headers));
    const url = asString(request.url) ?? "";
    const entry: RequestEntry = {
      cdpRequestId,
      startedMonotonic: asNumber(data.timestamp),
      record: {
        requestId: cdpRequestId,
        url: stripBrowserUrlCredentials(url),
        method: asString(request.method) ?? "GET",
        resourceType: asString(data.type) ?? "Other",
        timestamp: wallTime !== undefined ? Math.round(wallTime * 1000) : this.now(),
        failed: false,
        bodyAvailable: false,
        ...(requestHeaders ? { requestHeaders } : {}),
      },
    };
    this.byCdpId.set(cdpRequestId, entry);
    this.byRequestId.set(entry.record.requestId, entry);
    this.requests.push(entry);
    while (this.requests.length > this.capacity) {
      const dropped = this.requests.shift();
      if (!dropped) break;
      this.forget(dropped);
    }
  }

  private applyResponse(entry: RequestEntry, response: Record<string, unknown>): void {
    const status = asNumber(response.status);
    if (status !== undefined) entry.record.status = Math.trunc(status);
    const statusText = asString(response.statusText);
    if (statusText) entry.record.statusText = statusText;
    const mimeType = asString(response.mimeType);
    if (mimeType) entry.record.mimeType = mimeType;
    const headers = redactBrowserHeaders(asRecord(response.headers));
    if (headers && Object.keys(headers).length > 0) entry.record.responseHeaders = headers;
  }

  private onResponseReceived(cdpRequestId: string, data: Record<string, unknown>): void {
    const entry = this.byCdpId.get(cdpRequestId);
    if (!entry) return;
    const type = asString(data.type);
    if (type) entry.record.resourceType = type;
    this.applyResponse(entry, asRecord(data.response));
  }

  private finishTiming(entry: RequestEntry, data: Record<string, unknown>): void {
    const end = asNumber(data.timestamp);
    if (
      end !== undefined &&
      entry.startedMonotonic !== undefined &&
      end >= entry.startedMonotonic
    ) {
      entry.record.durationMs = Math.round((end - entry.startedMonotonic) * 1000);
    }
  }

  private onLoadingFinished(
    cdpRequestId: string,
    data: Record<string, unknown>,
    fetchBody?: BrowserResponseBodyFetcher,
  ): void {
    const entry = this.byCdpId.get(cdpRequestId);
    if (!entry) return;
    this.finishTiming(entry, data);
    const status = entry.record.status ?? 0;
    const wanted =
      (RETAINED_BODY_TYPES.has(entry.record.resourceType) || status >= 400) &&
      isTextualMimeType(entry.record.mimeType);
    if (!wanted || !fetchBody) return;
    entry.bodyFetch = fetchBody(cdpRequestId)
      .then(({ body, base64Encoded }) => {
        if (!this.byRequestId.has(entry.record.requestId)) return;
        const text = base64Encoded ? Buffer.from(body, "base64").toString("utf8") : body;
        this.retainBody(entry, text);
      })
      .catch(() => undefined)
      .finally(() => {
        entry.bodyFetch = undefined;
      });
  }

  private onLoadingFailed(cdpRequestId: string, data: Record<string, unknown>): void {
    const entry = this.byCdpId.get(cdpRequestId);
    if (!entry) return;
    this.finishTiming(entry, data);
    entry.record.failed = true;
    const blocked = asString(data.blockedReason);
    const errorText = asString(data.errorText) ?? (data.canceled === true ? "canceled" : "failed");
    entry.record.errorText = blocked ? `${errorText} (blocked: ${blocked})` : errorText;
  }

  private retainBody(entry: RequestEntry, text: string): void {
    const maxChars = this.options.bodyMaxChars ?? BROWSER_RESPONSE_BODY_MAX_CHARS;
    const truncated = text.length > maxChars;
    const kept = truncated ? text.slice(0, maxChars) : text;
    const bytes = Buffer.byteLength(kept, "utf8");
    const budget = this.options.bodyBudgetBytes ?? BROWSER_RESPONSE_BODY_TAB_BUDGET_BYTES;
    if (bytes > budget) return;
    this.releaseBody(entry);
    for (const candidate of this.requests) {
      if (this.retainedBodyBytes + bytes <= budget) break;
      if (candidate !== entry) this.releaseBody(candidate);
    }
    entry.body = { text: kept, size: text.length, truncated, bytes };
    entry.record.bodyAvailable = true;
    this.retainedBodyBytes += bytes;
  }

  private releaseBody(entry: RequestEntry): void {
    if (!entry.body) return;
    this.retainedBodyBytes -= entry.body.bytes;
    entry.body = undefined;
    entry.record.bodyAvailable = false;
  }

  private forget(entry: RequestEntry): void {
    this.releaseBody(entry);
    this.byRequestId.delete(entry.record.requestId);
    if (this.byCdpId.get(entry.cdpRequestId) === entry) this.byCdpId.delete(entry.cdpRequestId);
  }

  consoleMessages(options: BrowserConsoleMessagesOptions = {}): BrowserConsoleMessage[] {
    const minimum = options.level ?? "info";
    const since = options.since;
    const matching = this.console.filter(
      (message) =>
        browserConsoleLevelAtLeast(message.level, minimum) &&
        (since === undefined || message.timestamp >= since),
    );
    return newest(matching, options.limit).map((message) => ({ ...message }));
  }

  networkRequests(options: BrowserNetworkRequestsOptions = {}): BrowserNetworkRequest[] {
    const since = options.since;
    const matching = this.requests
      .map((entry) => entry.record)
      .filter(
        (record) =>
          (since === undefined || record.timestamp >= since) &&
          matchesBrowserUrlPattern(record.url, options.urlPattern) &&
          (!options.failedOnly || record.failed || (record.status ?? 0) >= 400),
      );
    return newest(matching, options.limit).map((record) => structuredClone(record));
  }

  async responseBody(requestId: string): Promise<BrowserResponseBodyLookup> {
    const entry = this.byRequestId.get(requestId);
    if (!entry) {
      return {
        ok: false,
        message: `No recorded request has id '${requestId}'; read tab.networkRequests() first`,
      };
    }
    if (entry.bodyFetch) {
      await Promise.race([
        entry.bodyFetch,
        new Promise<void>((resolve) => setTimeout(resolve, BODY_FETCH_WAIT_MS)),
      ]);
    }
    const { record } = entry;
    if (entry.body) {
      return {
        ok: true,
        responseBody: {
          requestId: record.requestId,
          url: record.url,
          mimeType: record.mimeType ?? "",
          body: entry.body.text,
          truncated: entry.body.truncated,
          size: entry.body.size,
        },
      };
    }
    if (record.failed && record.status === undefined) {
      return {
        ok: false,
        message: `Request '${requestId}' failed (${record.errorText ?? "no response"}), so it has no body`,
      };
    }
    if (record.mimeType !== undefined && !isTextualMimeType(record.mimeType)) {
      return {
        ok: false,
        message: `The response of '${requestId}' is ${record.mimeType || "binary"}; only text bodies can be read`,
      };
    }
    return {
      ok: false,
      message:
        `The body of '${requestId}' was not kept. Bodies are kept for documents, XHR and fetch ` +
        "responses and for error responses while the browser records requests.",
    };
  }

  clear(): void {
    this.console.length = 0;
    this.requests.length = 0;
    this.byCdpId.clear();
    this.byRequestId.clear();
    this.retainedBodyBytes = 0;
  }
}

/**
 * Reads Electron's `console-message` listener arguments: Electron 41 passes an event carrying
 * `{ level, message, lineNumber, sourceId }`; older builds pass them positionally.
 */
export function readConsoleMessageEvent(args: readonly unknown[]): {
  level: unknown;
  text: unknown;
  url?: unknown;
  lineNumber?: unknown;
} {
  const event = asRecord(args[0]);
  if (typeof event.message === "string") {
    return {
      level: event.level,
      text: event.message,
      url: event.sourceId,
      lineNumber: event.lineNumber,
    };
  }
  return { level: args[1], text: args[2], lineNumber: args[3], url: args[4] };
}

type PageLogCommand = Extract<
  BrowserCommand,
  { method: "consoleMessages" | "networkRequests" | "responseBody" }
>;

/** Answers one log command from a tab's recorder; shared by the in-app browser and the user's Chrome. */
export async function readBrowserPageLogs(
  logs: BrowserPageLogStore,
  command: PageLogCommand,
): Promise<Omit<BrowserCommandResult, "elapsedMs">> {
  if (command.method === "consoleMessages") {
    return { ok: true, consoleMessages: logs.consoleMessages(command) };
  }
  if (command.method === "networkRequests") {
    return { ok: true, networkRequests: logs.networkRequests(command) };
  }
  const lookup = await logs.responseBody(command.requestId);
  return lookup.ok
    ? { ok: true, responseBody: lookup.responseBody }
    : {
        ok: false,
        error: { code: "execution_error", message: lookup.message, sideEffect: "none" },
      };
}
