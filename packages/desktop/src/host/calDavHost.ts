/**
 * CalDAV calendar accounts on this window's Local Host (specs/caldav-calendar-accounts.md, row 3239).
 * The implementation (iCalendar parsing, WebDAV/CalDAV requests, account and cache files) loads on
 * first use, so Host startup does not load it and nothing contacts a server at startup. Only the two
 * public service methods are reachable, with runtime-validated commands.
 */
import type { ICalDavService } from "@orvlet/services/caldav/caldav";
import { calDavCommandSchema } from "@orvlet/shared/caldav";

type Implementation = import("@orvlet/services/caldav/caldavService").CalDavService;

export interface CalDavHostHandle {
  service: ICalDavService;
  dispose(): void;
}

export function createCalDavHost(options: {
  dataRoot: string;
  credentials: {
    load(key: string): Promise<string | null>;
    save(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
  };
  fetch?: typeof fetch;
  isOffline: () => Promise<boolean>;
  logger: {
    info(message: string, details?: unknown): void;
    warn(message: string, details?: unknown): void;
  };
}): CalDavHostHandle {
  let loading: Promise<Implementation> | null = null;
  let loaded: Implementation | null = null;
  let disposed = false;
  const load = (): Promise<Implementation> => {
    if (disposed) return Promise.reject(new Error("CalDAV accounts are shutting down."));
    loading ??= import("@orvlet/services/caldav/caldavService").then(
      async ({ createCalDavService }) => {
        const { createCalDavStore } = await import("@orvlet/services/caldav/caldavStore");
        loaded = createCalDavService({
          store: createCalDavStore({ dataRoot: options.dataRoot }),
          credentials: options.credentials,
          ...(options.fetch ? { fetch: options.fetch } : {}),
          isOffline: options.isOffline,
          logger: options.logger,
        });
        return loaded;
      },
    );
    return loading;
  };

  const service: ICalDavService = {
    async getState() {
      return (await load()).getState();
    },
    async run(command) {
      return (await load()).run(calDavCommandSchema.parse(command));
    },
  };

  return {
    service,
    dispose() {
      disposed = true;
      loaded = null;
    },
  };
}
