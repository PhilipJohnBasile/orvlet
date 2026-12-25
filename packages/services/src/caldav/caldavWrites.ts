// CalDAV writes and ETag conflicts (specs/caldav-calendar-accounts.md, "Writes and ETag conflicts"):
// explicit user actions with If-None-Match/If-Match, no retries, and both bodies kept on a conflict.
import { randomBytes } from "node:crypto";
import { CalDavError } from "./caldavErrors.js";
import type { CalDavClient } from "./caldavClient.js";
import type { CalDavStore } from "./caldavStore.js";
import { serializeICalendarEvent, updateICalendarEvent } from "./icalendar.js";
import { cachedEvent, toConflictView } from "./caldavViews.js";
import type {
  CalDavAccount,
  CalDavCache,
  CalDavCommand,
  CalDavCommandResult,
  CalDavConflict,
  CalDavState,
} from "@orvlet/shared/caldav";

export interface CalDavWriteContext {
  isOffline(): Promise<boolean>;
  findAccount(accountId: string): Promise<CalDavAccount>;
  clientFor(
    account: CalDavAccount,
  ): Promise<{ client: CalDavClient; secret: { password: string } }>;
  store: CalDavStore;
  state(): Promise<CalDavState>;
  fail(error: unknown, secrets: readonly string[]): Promise<CalDavCommandResult>;
  now(): number;
}

function conflictId(): string {
  return `conf-${randomBytes(8).toString("hex")}`;
}

export function createCalDavWrites(ctx: CalDavWriteContext) {
  const createEvent = async (
    command: Extract<CalDavCommand, { type: "createEvent" }>,
  ): Promise<CalDavCommandResult> => {
    if (await ctx.isOffline())
      return {
        ok: false,
        code: "offline",
        message: "Work offline is on, so Orvlet did not contact the CalDAV server.",
        state: await ctx.state(),
      };
    const account = await ctx.findAccount(command.accountId);
    const cache = await ctx.store.readCache(account.id);
    if (!cache.calendars.some((calendar) => calendar.href === command.calendarHref)) {
      return {
        ok: false,
        code: "invalid",
        message: "Sync this account and choose one of its calendars first.",
        state: await ctx.state(),
      };
    }
    const { client, secret } = await ctx.clientFor(account);
    try {
      const generated = serializeICalendarEvent(command.event, { now: ctx.now() });
      const href = new URL(
        `${command.calendarHref.replace(/\/+$/u, "")}/${encodeURIComponent(generated.uid)}.ics`,
      ).href;
      const written = await client.putEvent(href, generated.raw, { create: true });
      if (written.status === 409 || written.status === 412)
        return conflictResult(
          account,
          cache,
          "create",
          href,
          command.calendarHref,
          generated.raw,
          client,
        );
      if (!written.etag)
        throw new CalDavError("malformed", "The server stored the event but returned no ETag.");
      const event = cachedEvent(href, command.calendarHref, generated.raw, written.etag, ctx.now());
      await ctx.store.saveCache({
        ...cache,
        events: [...cache.events.filter((item) => item.href !== href), event],
      });
      return { ok: true, state: await ctx.state(), message: "Event created on the CalDAV server." };
    } catch (error) {
      return ctx.fail(error, [secret.password]);
    }
  };

  const updateEvent = async (
    command: Extract<CalDavCommand, { type: "updateEvent" }>,
  ): Promise<CalDavCommandResult> => {
    if (await ctx.isOffline())
      return {
        ok: false,
        code: "offline",
        message: "Work offline is on, so Orvlet did not contact the CalDAV server.",
        state: await ctx.state(),
      };
    const account = await ctx.findAccount(command.accountId);
    const cache = await ctx.store.readCache(account.id);
    const unresolved = cache.conflicts.find((conflict) => conflict.href === command.href);
    if (unresolved)
      return {
        ok: false,
        code: "conflict",
        message: "Both copies are kept. Choose Keep mine or Keep server before changing this event.",
        conflict: toConflictView(unresolved),
        state: await ctx.state(),
      };
    const cached = cache.events.find((event) => event.href === command.href);
    if (!cached)
      return {
        ok: false,
        code: "notFound",
        message: "This event is no longer in the local cache; sync the account first.",
        state: await ctx.state(),
      };
    if ((command.changes.end ?? cached.end) < (command.changes.start ?? cached.start)) {
      return {
        ok: false,
        code: "invalid",
        message: "The event ends before it starts.",
        state: await ctx.state(),
      };
    }
    const { client, secret } = await ctx.clientFor(account);
    try {
      const updated = updateICalendarEvent(cached.raw, command.changes, ctx.now());
      const written = await client.putEvent(cached.href, updated.raw, { etag: cached.etag });
      if (written.status === 409 || written.status === 412)
        return conflictResult(
          account,
          cache,
          "update",
          cached.href,
          cached.calendarHref,
          updated.raw,
          client,
        );
      if (!written.etag)
        throw new CalDavError("malformed", "The server stored the event but returned no ETag.");
      const event = cachedEvent(
        cached.href,
        cached.calendarHref,
        updated.raw,
        written.etag,
        ctx.now(),
      );
      await ctx.store.saveCache({
        ...cache,
        events: cache.events.map((item) => (item.href === cached.href ? event : item)),
      });
      return { ok: true, state: await ctx.state(), message: "Event updated on the CalDAV server." };
    } catch (error) {
      return ctx.fail(error, [secret.password]);
    }
  };

  const deleteEvent = async (
    command: Extract<CalDavCommand, { type: "deleteEvent" }>,
  ): Promise<CalDavCommandResult> => {
    if (await ctx.isOffline())
      return {
        ok: false,
        code: "offline",
        message: "Work offline is on, so Orvlet did not contact the CalDAV server.",
        state: await ctx.state(),
      };
    const account = await ctx.findAccount(command.accountId);
    const cache = await ctx.store.readCache(account.id);
    const unresolved = cache.conflicts.find((conflict) => conflict.href === command.href);
    if (unresolved)
      return {
        ok: false,
        code: "conflict",
        message: "Both copies are kept. Choose Keep mine or Keep server before changing this event.",
        conflict: toConflictView(unresolved),
        state: await ctx.state(),
      };
    const cached = cache.events.find((event) => event.href === command.href);
    if (!cached)
      return {
        ok: false,
        code: "notFound",
        message: "This event is no longer in the local cache; sync the account first.",
        state: await ctx.state(),
      };
    const { client, secret } = await ctx.clientFor(account);
    try {
      const written = await client.deleteEvent(cached.href, cached.etag);
      if (written.status === 409 || written.status === 412)
        return conflictResult(
          account,
          cache,
          "delete",
          cached.href,
          cached.calendarHref,
          cached.raw,
          client,
        );
      await ctx.store.saveCache({
        ...cache,
        events: cache.events.filter((item) => item.href !== cached.href),
      });
      return {
        ok: true,
        state: await ctx.state(),
        message: "Event deleted from the CalDAV server.",
      };
    } catch (error) {
      return ctx.fail(error, [secret.password]);
    }
  };

  const conflictResult = async (
    account: CalDavAccount,
    cache: CalDavCache,
    kind: CalDavConflict["kind"],
    href: string,
    calendarHref: string,
    localRaw: string,
    client: CalDavClient,
  ): Promise<CalDavCommandResult> => {
    let remote: { raw: string; etag: string } | null = null;
    try {
      remote = await client.getEvent(href);
    } catch (error) {
      // A failed fetch does not prove deletion; retain the last known remote body.
      if (!(error instanceof CalDavError) || error.code !== "notFound") {
        const previous = cache.events.find((event) => event.href === href);
        remote = previous ? { raw: previous.raw, etag: previous.etag } : null;
      }
    }
    const conflict: CalDavConflict = {
      id: conflictId(),
      kind,
      href,
      calendarHref,
      detectedAt: ctx.now(),
      local: { etag: null, raw: localRaw },
      remote: remote ? { etag: remote.etag, raw: remote.raw } : null,
    };
    const events = remote
      ? [
          ...cache.events.filter((event) => event.href !== href),
          cachedEvent(href, calendarHref, remote.raw, remote.etag, ctx.now()),
        ]
      : cache.events.filter((event) => event.href !== href);
    await ctx.store.saveCache({
      ...cache,
      events,
      conflicts: [...cache.conflicts.filter((item) => item.href !== href), conflict],
    });
    return {
      ok: false,
      code: "conflict",
      message: remote
        ? "The server changed this event. Both copies are kept; choose which one to keep."
        : "The server refused this change. Your copy is kept; sync to see the server's current event.",
      conflict: toConflictView(conflict),
      state: await ctx.state(),
    };
  };

  const resolveConflict = async (
    command: Extract<CalDavCommand, { type: "resolveConflict" }>,
  ): Promise<CalDavCommandResult> => {
    if (await ctx.isOffline())
      return {
        ok: false,
        code: "offline",
        message: "Work offline is on, so Orvlet did not contact the CalDAV server.",
        state: await ctx.state(),
      };
    const account = await ctx.findAccount(command.accountId);
    const cache = await ctx.store.readCache(account.id);
    const conflict = cache.conflicts.find((item) => item.id === command.conflictId);
    if (!conflict)
      return {
        ok: false,
        code: "notFound",
        message: "This conflict is no longer open.",
        state: await ctx.state(),
      };
    const { client, secret } = await ctx.clientFor(account);
    try {
      if (command.resolution === "keepRemote") {
        const remaining = cache.conflicts.filter((item) => item.id !== conflict.id);
        const events = conflict.remote
          ? [
              ...cache.events.filter((event) => event.href !== conflict.href),
              cachedEvent(
                conflict.href,
                conflict.calendarHref,
                conflict.remote.raw,
                conflict.remote.etag ??
                  cache.events.find((event) => event.href === conflict.href)?.etag ??
                  "unknown",
                ctx.now(),
              ),
            ]
          : cache.events.filter((event) => event.href !== conflict.href);
        await ctx.store.saveCache({ ...cache, conflicts: remaining, events });
        return { ok: true, state: await ctx.state(), message: "Kept the server's copy." };
      }
      if (!conflict.local)
        return {
          ok: false,
          code: "invalid",
          message: "This conflict has no local copy to keep.",
          state: await ctx.state(),
        };
      let remoteEtag = conflict.remote?.etag;
      if (!remoteEtag) {
        try {
          const remote = await client.getEvent(conflict.href);
          remoteEtag = remote.etag;
        } catch (error) {
          if (!(error instanceof CalDavError) || error.code !== "notFound") throw error;
          if (conflict.kind === "delete") {
            await ctx.store.saveCache({ ...cache,
              conflicts: cache.conflicts.filter((item) => item.id !== conflict.id),
              events: cache.events.filter((item) => item.href !== conflict.href) });
            return { ok: true, state: await ctx.state(), message: "The event is already absent on the server." };
          }
          // Confirmed absence authorizes only conditional creation, never an overwrite.
        }
      }
      const written = conflict.kind === "delete"
        ? await client.deleteEvent(conflict.href, remoteEtag!)
        : await client.putEvent(conflict.href, conflict.local.raw, remoteEtag ? { etag: remoteEtag } : { create: true });
      if (written.status === 409 || written.status === 412)
        return conflictResult(
          account,
          { ...cache, conflicts: cache.conflicts.filter((item) => item.id !== conflict.id) },
          conflict.kind,
          conflict.href,
          conflict.calendarHref,
          conflict.local.raw,
          client,
        );
      if (conflict.kind === "delete") {
        await ctx.store.saveCache({ ...cache,
          conflicts: cache.conflicts.filter((item) => item.id !== conflict.id),
          events: cache.events.filter((item) => item.href !== conflict.href) });
        return { ok: true, state: await ctx.state(), message: "Deleted the event on the server." };
      }
      if (!written.etag)
        throw new CalDavError("malformed", "The server stored the event but returned no ETag.");
      const event = cachedEvent(
        conflict.href,
        conflict.calendarHref,
        conflict.local.raw,
        written.etag,
        ctx.now(),
      );
      await ctx.store.saveCache({
        ...cache,
        conflicts: cache.conflicts.filter((item) => item.id !== conflict.id),
        events: [...cache.events.filter((item) => item.href !== conflict.href), event],
      });
      return {
        ok: true,
        state: await ctx.state(),
        message: "Kept your copy on the CalDAV server.",
      };
    } catch (error) {
      return ctx.fail(error, [secret.password]);
    }
  };

  return { createEvent, updateEvent, deleteEvent, resolveConflict };
}
