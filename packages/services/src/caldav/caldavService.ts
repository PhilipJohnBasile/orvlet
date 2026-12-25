// The Local Host's CalDAV calendar service (specs/caldav-calendar-accounts.md, row 3239). It owns the
// account file, the OS-backed secret, the cache and every request. Saving or reading state makes no
// request; only a user sync or write contacts the server, with no timers or hidden retries.
import { randomBytes } from "node:crypto";
import { CalDavError, toCalDavFailure } from "./caldavErrors.js";
import { createCalDavClient } from "./caldavClient.js";
import { createCalDavWrites } from "./caldavWrites.js";
import { applyCalDavSync, type CalDavCalendarFetch } from "./caldavSync.js";
import type { CalDavStore } from "./caldavStore.js";
import { eventView, toConflictView } from "./caldavViews.js";
import {
  calDavCommandSchema,
  calDavSecretKey,
  type CalDavAccount,
  type CalDavAccountView,
  type CalDavCache,
  type CalDavCommand,
  type CalDavCommandResult,
  type CalDavState,
  type CalDavSyncError,
} from "@orvlet/shared/caldav";

export interface CalDavCredentialPort {
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface CalDavServiceDeps {
  store: CalDavStore;
  credentials: CalDavCredentialPort;
  fetch?: typeof fetch;
  isOffline: () => Promise<boolean>;
  now?: () => number;
  timeoutMs?: number;
  logger?: {
    info(message: string, details?: unknown): void;
    warn(message: string, details?: unknown): void;
  };
}

export interface CalDavService {
  getState(): Promise<CalDavState>;
  run(command: CalDavCommand): Promise<CalDavCommandResult>;
}

function accountId(): string {
  return `cal-${randomBytes(6).toString("hex")}`;
}

export function createCalDavService(deps: CalDavServiceDeps): CalDavService {
  const now = deps.now ?? Date.now;
  const lastErrors = new Map<string, string>();

  const findAccount = async (accountIdValue: string): Promise<CalDavAccount> => {
    const { accounts } = await deps.store.readAccounts();
    const account = accounts.find((candidate) => candidate.id === accountIdValue);
    if (!account) throw new CalDavError("notFound", "This CalDAV account no longer exists.");
    return account;
  };

  const loadSecret = async (accountIdValue: string): Promise<{ password: string }> => {
    const raw = await deps.credentials.load(calDavSecretKey(accountIdValue));
    if (!raw)
      throw new CalDavError("auth", "Save the password for this CalDAV account before syncing.");
    try {
      const parsed = JSON.parse(raw) as { password?: unknown };
      if (typeof parsed.password !== "string" || parsed.password.length === 0)
        throw new Error("empty");
      return { password: parsed.password };
    } catch {
      throw new CalDavError("auth", "The saved CalDAV password cannot be read; save it again.");
    }
  };

  const clientFor = async (account: CalDavAccount) => {
    const secret = await loadSecret(account.id);
    return {
      client: createCalDavClient({
        url: account.url,
        username: account.username,
        password: secret.password,
        ...(deps.fetch ? { fetch: deps.fetch } : {}),
        ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {}),
      }),
      secret,
    };
  };

  const viewOf = (cache: CalDavCache, lastError?: string): Omit<CalDavAccountView, "account"> => ({
    calendars: cache.calendars,
    events: [...cache.events]
      .sort((a, b) => a.start - b.start || a.href.localeCompare(b.href))
      .slice(0, 1_000)
      .map((event) => eventView(event)),
    eventsTruncated: cache.events.length > 1_000,
    conflicts: cache.conflicts.map((conflict) => toConflictView(conflict)),
    ...(cache.syncedAt ? { syncedAt: cache.syncedAt } : {}),
    lastErrors: cache.errors,
    ...(lastError ? { lastError } : {}),
  });

  const state = async (): Promise<CalDavState> => {
    const { accounts, problem } = await deps.store.readAccounts();
    const views: CalDavAccountView[] = [];
    for (const account of accounts) {
      const cache = await deps.store.readCache(account.id);
      views.push({ ...viewOf(cache, lastErrors.get(account.id)), account });
    }
    return { accounts: views, ...(problem ? { problem } : {}) };
  };

  const fail = async (error: unknown, secrets: readonly string[]): Promise<CalDavCommandResult> => {
    const failure = toCalDavFailure(error, secrets);
    return { ok: false, code: failure.code, message: failure.message, state: await state() };
  };

  const writes = createCalDavWrites({
    isOffline: deps.isOffline,
    findAccount,
    clientFor,
    store: deps.store,
    state,
    fail,
    now,
  });

  const saveAccount = async (
    command: Extract<CalDavCommand, { type: "saveAccount" }>,
  ): Promise<CalDavCommandResult> => {
    const id = command.accountId ?? accountId();
    const existing = command.accountId ? await findAccount(command.accountId) : undefined;
    if (existing && (existing.url !== command.draft.url || existing.username !== command.draft.username))
      throw new CalDavError("invalid", "Add a separate account for a different calendar endpoint or user; existing cached data was kept.");
    const account: CalDavAccount = {
      id,
      label: command.draft.label,
      url: command.draft.url,
      username: command.draft.username,
      createdAt: existing?.createdAt ?? now(),
      ...(existing?.identity ? { identity: existing.identity } : {}),
    };
    const existingSecret = existing ? await deps.credentials.load(calDavSecretKey(id)) : null;
    if (!command.secret && !existingSecret)
      return {
        ok: false,
        code: "auth",
        message: "Enter this CalDAV account's password.",
        state: await state(),
      };
    if (command.secret !== undefined && command.secret.length === 0)
      return {
        ok: false,
        code: "auth",
        message: "Enter this CalDAV account's password.",
        state: await state(),
      };
    if (command.secret) {
      try {
        await deps.credentials.save(
          calDavSecretKey(id),
          JSON.stringify({ password: command.secret }),
        );
      } catch {
        return {
          ok: false,
          code: "unavailable",
          message: "The password could not be saved in this Mac's OS-backed credential storage.",
          state: await state(),
        };
      }
    }
    try {
      await deps.store.updateAccounts((accounts) => [
        ...accounts.filter((candidate) => candidate.id !== id),
        account,
      ]);
    } catch (error) {
      if (command.secret) {
        if (existingSecret)
          await deps.credentials.save(calDavSecretKey(id), existingSecret).catch(() => undefined);
        else await deps.credentials.delete(calDavSecretKey(id)).catch(() => undefined);
      }
      throw error;
    }
    lastErrors.delete(id);
    loggerInfo("saved CalDAV account", { accountId: id, host: new URL(account.url).host });
    return {
      ok: true,
      state: await state(),
      message: "Saved. Sync now when you want to read this account's calendars.",
    };
  };

  const sync = async (
    command: Extract<CalDavCommand, { type: "sync" }>,
  ): Promise<CalDavCommandResult> => {
    if (await deps.isOffline())
      return {
        ok: false,
        code: "offline",
        message: "Work offline is on, so Orvlet did not contact the CalDAV server.",
        state: await state(),
      };
    const account = await findAccount(command.accountId);
    const cache = await deps.store.readCache(account.id);
    const { client, secret } = await clientFor(account);
    try {
      const discovery = await client.discover();
      const fetches: CalDavCalendarFetch[] = [];
      for (const calendar of discovery.calendars) {
        try {
          const listed = await client.listEvents(calendar.href);
          const errors: CalDavSyncError[] = listed.failures.map((failure) => ({
            calendarHref: calendar.href,
            code: "malformed",
            message: `The server refused one event in this calendar (HTTP ${failure.status}).`,
          }));
          fetches.push({ calendar, events: listed.events, errors });
        } catch (error) {
          const failure = toCalDavFailure(error, [secret.password]);
          fetches.push({
            calendar,
            errors: [{ calendarHref: calendar.href, code: failure.code, message: failure.message }],
          });
        }
      }
      const next = applyCalDavSync(cache, discovery.calendars, fetches, now());
      await deps.store.saveCache(next);
      lastErrors.delete(account.id);
      loggerInfo("synced CalDAV account", {
        accountId: account.id,
        calendars: next.calendars.length,
        events: next.events.length,
      });
      return {
        ok: true,
        state: await state(),
        message:
          next.errors.length > 0
            ? `Synced with ${next.errors.length} calendar problem${next.errors.length === 1 ? "" : "s"}.`
            : "Synced.",
      };
    } catch (error) {
      const failure = toCalDavFailure(error, [secret.password]);
      lastErrors.set(account.id, failure.message);
      loggerWarn("CalDAV sync failed", { accountId: account.id, code: failure.code });
      return { ok: false, code: failure.code, message: failure.message, state: await state() };
    }
  };

  const loggerInfo = (message: string, details?: unknown) => deps.logger?.info(message, details);
  const loggerWarn = (message: string, details?: unknown) => deps.logger?.warn(message, details);

  const execute = async (command: CalDavCommand): Promise<CalDavCommandResult> => {
      let parsed: CalDavCommand;
      try {
        parsed = calDavCommandSchema.parse(command);
      } catch {
        return {
          ok: false,
          code: "invalid",
          message: "The CalDAV command is not valid.",
          state: await state(),
        };
      }
      try {
        switch (parsed.type) {
          case "saveAccount":
            return await saveAccount(parsed);
          case "removeAccount": {
            await deps.credentials.delete(calDavSecretKey(parsed.accountId));
            await deps.store.removeCache(parsed.accountId);
            await deps.store.updateAccounts((accounts) =>
              accounts.filter((candidate) => candidate.id !== parsed.accountId),
            );
            lastErrors.delete(parsed.accountId);
            return { ok: true, state: await state(), message: "Removed." };
          }
          case "sync":
            return await sync(parsed);
          case "createEvent":
            return await writes.createEvent(parsed);
          case "updateEvent":
            return await writes.updateEvent(parsed);
          case "deleteEvent":
            return await writes.deleteEvent(parsed);
          case "resolveConflict":
            return await writes.resolveConflict(parsed);
        }
      } catch (error) {
        return fail(error, []);
      }
  };
  let tail: Promise<unknown> = Promise.resolve();
  return { getState: state, run(command) {
    const result = tail.then(() => execute(command));
    tail = result.catch(() => undefined);
    return result;
  } };
}
