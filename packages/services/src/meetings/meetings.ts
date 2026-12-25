import type { ModelSelection } from "@orvlet/shared";
import { ServiceChannels } from "@orvlet/shared";
import type { MeetingTarget, MeetingPage, MeetingEdit, MeetingSegment, MeetingCalendarSettings, MeetingCalendarSnapshot } from "@orvlet/shared/meetings";
import { createServiceDescriptor } from "../descriptors.js";

export interface IMeetingsService {
  list(target: MeetingTarget): Promise<Array<Pick<MeetingPage, "id" | "title" | "updatedAt" | "status">>>;
  create(target: MeetingTarget): Promise<MeetingPage>;
  get(params: MeetingTarget & { id: string }): Promise<MeetingPage>;
  update(params: MeetingTarget & { id: string; revision: number; edit: MeetingEdit }): Promise<MeetingPage>;
  append(params: MeetingTarget & { id: string; segments: MeetingSegment[] }): Promise<MeetingPage>;
  summarize(params: MeetingTarget & { id: string; selection: ModelSelection; operationId: string }): Promise<MeetingPage>;
  cancel(params: MeetingTarget & { operationId: string }): Promise<void>;
  getCalendarSettings(target: MeetingTarget): Promise<MeetingCalendarSettings>;
  setCalendarSettings(params: MeetingTarget & { settings: MeetingCalendarSettings }): Promise<MeetingCalendarSettings>;
  refreshCalendar(target: MeetingTarget): Promise<MeetingCalendarSnapshot>;
  openCalendarEvent(params: MeetingTarget & { eventKey: string }): Promise<MeetingPage>;
}
export const IMeetingsService = createServiceDescriptor<IMeetingsService>(ServiceChannels.Meetings);
