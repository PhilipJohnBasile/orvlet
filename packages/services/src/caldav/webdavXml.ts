import { davResponses, davChild } from "@orvlet/shared/dav-xml";
// WebDAV/CalDAV XML for the client (specs/caldav-calendar-accounts.md): one small, bounded parser for
// multistatus answers and the request bodies discovery and calendar-query need. Namespace prefixes
// vary by server, so tags are matched by namespace and local name. Malformed XML fails closed.
import { CalDavError } from "./caldavErrors.js";

export interface CalDavMultiStatusEntry {
  href: string;
  status: number;
  hasPropertyStatuses: boolean;
  etag?: string;
  calendarData?: string;
  displayName?: string;
  ctag?: string;
  syncToken?: string;
  resourceTypes: string[];
  resourceTypeReadable: boolean;
  componentTypes: string[];
}

export function parseMultiStatus(xml: string): CalDavMultiStatusEntry[] {
  try { return davResponses(xml).map((entry) => {
    const prop = (name: string, ns = "DAV:") => entry.propertyStatuses.some((item) =>
      item.name === name && item.namespace === ns && (item.status < 200 || item.status >= 300))
      ? undefined : entry.props.find((item) => item.name === name && item.namespace === ns);
    const card = "urn:ietf:params:xml:ns:caldav";
    return { href: entry.href, status: entry.status, hasPropertyStatuses: entry.propertyStatuses.length > 0,
      etag: prop("getetag")?.text, calendarData: prop("calendar-data", card)?.text,
      displayName: prop("displayname")?.text, ctag: prop("getctag", "http://calendarserver.org/ns/")?.text,
      syncToken: prop("sync-token")?.text,
      resourceTypeReadable: Boolean(prop("resourcetype")) && !entry.propertyStatuses.some((item) =>
        item.name === "resourcetype" && item.namespace === "DAV:" && (item.status < 200 || item.status >= 300)),
      resourceTypes: prop("resourcetype")?.children.filter((item) =>
        (item.namespace === "DAV:" && item.name === "collection") ||
        (item.namespace === card && item.name === "calendar")).map((item) => item.name) ?? [],
      componentTypes: [...(prop("supported-calendar-component-set", card)?.inner ?? "").matchAll(/name=["']([^"']+)["']/gu)].map((m) => m[1]!) };
  }); } catch { throw new CalDavError("malformed", "The server returned malformed DAV XML."); }
}

export const PRINCIPAL_PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/><d:displayname/></d:prop></d:propfind>`;
export const HOME_PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:resourcetype/><d:displayname/><c:calendar-home-set/></d:prop></d:propfind>`;
export const CALENDAR_PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:resourcetype/><d:displayname/><d:getctag/><d:sync-token/><c:supported-calendar-component-set/></d:prop></d:propfind>`;
export const CALENDAR_QUERY_BODY = `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"/></c:comp-filter></c:filter></c:calendar-query>`;

function propertyHref(xml: string, name: string, ns: string): string | undefined {
  try {
    const props = davResponses(xml)[0]?.props ?? [];
    const property = props.find((item) => item.name === name && item.namespace === ns);
    return property ? davChild(property, "href")?.text.trim() : undefined;
  } catch { throw new CalDavError("malformed", "The server returned malformed discovery XML."); }
}
export function principalHref(xml: string): string | undefined {
  return propertyHref(xml, "current-user-principal", "DAV:");
}
export function calendarHomeHref(xml: string): string | undefined {
  return propertyHref(xml, "calendar-home-set", "urn:ietf:params:xml:ns:caldav");
}
