// CalDAV calendar accounts on the Local Host (specs/caldav-calendar-accounts.md, row 3239): the
// renderer-facing contract. Browser-safe: types and the channel descriptor only. Two methods keep
// every state change behind one runtime-validated command union.
import type { CalDavCommand, CalDavCommandResult, CalDavState } from "@orvlet/shared/caldav";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface ICalDavService {
  /** Accounts, calendars, cached events and conflicts. Reads local files only; contacts nothing. */
  getState(): Promise<CalDavState>;
  /** Save, remove, sync, create, update, delete or resolve; the Host validates the command again. */
  run(command: CalDavCommand): Promise<CalDavCommandResult>;
}

export const ICalDavService = createServiceDescriptor<ICalDavService>(ServiceChannels.CalDav);
