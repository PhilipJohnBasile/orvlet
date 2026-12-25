import { davResponses, davChild, type DavResponse } from "@orvlet/shared/dav-xml";
import { davRequest, davUrl, readDavBody, DavTransportError, isStrongDavEtag } from "@orvlet/shared/dav-transport";
// CardDAV client for contact accounts (specs/carddav-contacts.md; RFC 6352 and RFC 4918):
// discovery, an addressbook-query REPORT, ETag-guarded PUT and bounded GET. One client instance is
// one operation: it caches only the discovered address book, sends one request at a time, never
// follows a redirect, never retries, and never sends a request outside the account's origin or
// address book collection.
import { createHash } from "node:crypto";
import {
  CONTACT_LIMITS,
  type ContactSummary,
} from "@orvlet/shared/account-connectors";
import { accountError, AccountConnectorError } from "./accountErrors.js";
import { type BoundedHttpResponse } from "./boundedHttp.js";
import { parseVCard, type ParsedContact } from "./vcard.js";

const DAV = "DAV:";
const CARD = "urn:ietf:params:xml:ns:carddav";

export interface CardDavAddressBook {
  /** Absolute collection URL, always on the account's origin. */
  url: string;
  name: string;
  principal?: string;
}

export interface RemoteContact extends ParsedContact {
  href: string;
  etag: string;
}

export interface CardDavClientOptions {
  /** The server root or the exact address book URL the user saved. */
  baseUrl: string;
  addressBookUrl?: string;
  username: string;
  password: string;
  fetch: typeof fetch;
  signal: AbortSignal;
}

function responseBlocks(xml: string): DavResponse[] {
  try {
    return davResponses(xml).map((entry) => {
      if (entry.status < 200 || entry.status >= 300)
        throw accountError("malformed", "The CardDAV report was incomplete; no partial import was planned.");
      return entry;
    });
  } catch (error) {
    if (error instanceof AccountConnectorError) throw error;
    throw accountError("malformed", "The server returned malformed DAV XML.");
  }
}

function property(block: DavResponse, name: string, namespace: string) {
  if (block.propertyStatuses.some((item) => item.name === name && item.namespace === namespace &&
    (item.status < 200 || item.status >= 300))) return undefined;
  return block.props.find((item) => item.name === name && item.namespace === namespace);
}

function singleLine(value: string): string {
  return value.replace(/[\r\n\u0000]+/gu, " ").trim();
}

function safeDisplayName(value: string | undefined, fallback: string): string {
  const clean = singleLine(value ?? "");
  return clean.slice(0, 500) || fallback;
}

function pathName(href: string): string {
  try {
    const segments = new URL(href).pathname.split("/").filter(Boolean);
    return decodeURIComponent(segments.at(-1) ?? "") || "Address book";
  } catch {
    return "Address book";
  }
}

function propfindBody(): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<D:propfind xmlns:D="${DAV}" xmlns:C="${CARD}">`,
    "<D:prop>",
    "<D:resourcetype/>",
    "<D:displayname/>",
    "<D:current-user-principal/>",
    "<C:addressbook-home-set/>",
    "</D:prop>",
    "</D:propfind>",
  ].join("");
}

function queryBody(): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    `<C:addressbook-query xmlns:D="${DAV}" xmlns:C="${CARD}">`,
    "<D:prop><D:getetag/><C:address-data content-type=\"text/vcard\" version=\"4.0\"/></D:prop>",
    "<C:filter/>",
    "</C:addressbook-query>",
  ].join("");
}

interface CollectionInfo {
  href: string;
  addressBook: boolean;
  name: string;
  principal?: string;
  home?: string;
}

export class CardDavClient {
  private readonly origin: string;
  private readonly authorization: string;
  private addressBook: CardDavAddressBook | null = null;

  constructor(private readonly options: CardDavClientOptions) {
    this.origin = davUrl(options.baseUrl).origin;
    this.authorization = `Basic ${Buffer.from(`${options.username}:${options.password}`, "utf8").toString("base64")}`;
  }

  private request(method: string, url: string, init: { headers?: Record<string, string>; body?: string; maxBytes?: number } = {}): Promise<BoundedHttpResponse> {
    return (async () => {
      try {
        const response = await davRequest({ fetch: this.options.fetch, signal: this.options.signal,
          base: davUrl(this.options.baseUrl), url, method,
          headers: { authorization: this.authorization, ...init.headers },
          ...(init.body !== undefined ? { body: init.body } : {}) });
        return { status: response.status, headers: response.headers,
          body: Buffer.from(await readDavBody(response, init.maxBytes ?? 8 * 1_048_576)) };
      } catch (error) {
        if (error instanceof DavTransportError) throw accountError(
          error.code === "redirect" ? "network" : error.code, error.message);
        throw accountError("network", "The CardDAV request failed. Nothing was retried.");
      }
    })();
  }

  private absolute(href: string): string {
    let url: URL;
    try {
      url = new URL(href, this.options.addressBookUrl ?? this.options.baseUrl);
    } catch {
      throw accountError("malformed", "The CardDAV server answered with an address Orvlet cannot read.");
    }
    if (url.origin !== this.origin) throw accountError("resource", "The CardDAV server answered with an address on another host; Orvlet refuses it.");
    if (url.username || url.password || url.hash) throw accountError("resource", "The CardDAV server answered with credentials in an address; Orvlet refuses it.");
    return url.toString();
  }

  private collectionInfo(block: DavResponse): CollectionInfo {
    const href = this.absolute(block.href);
    const resourceType = property(block, "resourcetype", DAV);
    if (!resourceType) throw accountError("malformed", "The CardDAV collection classification was incomplete.");
    const principalProperty = property(block, "current-user-principal", DAV);
    const homeProperty = property(block, "addressbook-home-set", CARD);
    const principal = principalProperty && davChild(principalProperty, "href", DAV)?.text.trim();
    const home = homeProperty && davChild(homeProperty, "href", DAV)?.text.trim();
    return {
      href,
      addressBook: Boolean(davChild(resourceType, "addressbook", CARD)),
      name: safeDisplayName(property(block, "displayname", DAV)?.text, pathName(href)),
      ...(principal ? { principal: this.absolute(principal) } : {}),
      ...(home ? { home: this.absolute(home) } : {}),
    };
  }

  private async propfind(url: string, depth: "0" | "1"): Promise<CollectionInfo[]> {
    const response = await this.request("PROPFIND", url, {
      headers: { depth, "content-type": "application/xml; charset=utf-8" },
      body: propfindBody(),
    });
    if (response.status !== 207) {
      throw accountError(
        response.status === 401 ? "auth" : response.status === 403 ? "scope" : response.status === 404 ? "notFound" : "malformed",
        `The CardDAV server answered PROPFIND with HTTP ${response.status}${response.status === 401 ? ": the user name or password was rejected" : response.status === 403 ? ": the account cannot read this address book" : ""}.`,
      );
    }
    const blocks = responseBlocks(response.body.toString("utf8"));
    if (blocks.length === 0) throw accountError("malformed", "The CardDAV server answered PROPFIND without a usable collection; nothing from it was used.");
    return blocks.map((block) => this.collectionInfo(block));
  }

  async resolveAddressBook(): Promise<CardDavAddressBook> {
    if (this.addressBook) return this.addressBook;
    const direct = await this.propfind(this.options.addressBookUrl ?? this.options.baseUrl, "0");
    const first = direct.find((item) => item.href === this.absolute(this.options.addressBookUrl ?? this.options.baseUrl)) ?? direct[0]!;
    if (first.addressBook) {
      this.addressBook = { url: first.href, name: first.name, ...(first.principal ? { principal: first.principal } : {}) };
      return this.addressBook;
    }
    if (this.options.addressBookUrl) {
      throw accountError("resource", `The saved address is not a CardDAV address book. Open Settings → Connectors → Accounts and check the address book URL.`);
    }
    // A principal may answer with the home set directly; otherwise ask the current user's principal.
    let home = first.home;
    if (!home && first.principal) {
      const principal = await this.propfind(first.principal, "0");
      home = principal.map((item) => item.home).find(Boolean);
    }
    if (!home) {
      throw accountError("resource", "This server did not advertise a CardDAV address book. Check the address, the user name and the password, or enter the exact address book URL.");
    }
    const homeChildren = await this.propfind(home, "1");
    const books = homeChildren.filter((item) => item.addressBook);
    if (books.length === 0) throw accountError("resource", "The CardDAV account has no address book. Create one in the service or enter its exact URL.");
    if (books.length > 1) {
      const names = books.map((book) => `${book.name} (${book.href})`).slice(0, 8).join(", ");
      throw accountError("resource", `This CardDAV account has ${books.length} address books (${names}). Enter the exact address book URL in Settings → Connectors → Accounts. Nothing was changed.`);
    }
    this.addressBook = { url: books[0]!.href, name: books[0]!.name };
    return this.addressBook;
  }

  /** Check: discovery only. It records the service-reported name and principal, nothing else. */
  async check(): Promise<{ identity: string; message: string; addressBook: CardDavAddressBook }> {
    const book = await this.resolveAddressBook();
    const host = new URL(book.url).host;
    const identity = `${book.name} at ${host}`.slice(0, 320);
    return { identity, message: `Connected to "${book.name}" at ${host}.`, addressBook: book };
  }

  private async reportAll(): Promise<{ contacts: RemoteContact[]; skipped: number; addressBook: CardDavAddressBook }> {
    const book = await this.resolveAddressBook();
    const response = await this.request("REPORT", book.url, {
      headers: { depth: "1", "content-type": "application/xml; charset=utf-8" },
      body: queryBody(),
    });
    if (response.status !== 207) {
      throw accountError(
        response.status === 401 ? "auth" : response.status === 403 ? "scope" : "malformed",
        `The CardDAV server answered the address book report with HTTP ${response.status}. Nothing was changed.`,
      );
    }
    const contacts: RemoteContact[] = [];
    let skipped = 0;
    for (const block of responseBlocks(response.body.toString("utf8"))) {
      const hrefValue = block.href;
      if (!hrefValue) {
        skipped += 1;
        continue;
      }
      let href: string;
      try {
        href = this.assertInside(book, hrefValue);
      } catch {
        skipped += 1;
        continue;
      }
      const etag = property(block, "getetag", DAV)?.text ?? "";
      if (!isStrongDavEtag(etag)) { skipped += 1; continue; }
      const data = property(block, "address-data", CARD);
      if (!data) { skipped += 1; continue; }
      let raw = data.text;
      if (raw.trim().length === 0) raw = await this.getText(href);
      if (!raw || Buffer.byteLength(raw, "utf8") > CONTACT_LIMITS.addressObjectBytes) {
        skipped += 1;
        continue;
      }
      try {
        const parsed = parseVCard(raw);
        contacts.push({ ...parsed, contact: { ...parsed.contact, id: href, etag }, href, etag });
      } catch {
        skipped += 1;
      }
    }
    return { contacts, skipped, addressBook: book };
  }

  private assertInside(book: CardDavAddressBook, href: string): string {
    const target = this.absolute(href);
    const collection = new URL(book.url);
    const targetUrl = new URL(target);
    if (targetUrl.origin !== this.origin) throw accountError("resource", "The CardDAV address is on another host; Orvlet refuses it.");
    if (/%(?:2f|5c|25)/iu.test(targetUrl.pathname) || targetUrl.pathname.includes("\\"))
      throw accountError("resource", "Encoded path separators are not accepted for contact resources.");
    const collectionPath = collection.pathname.endsWith("/") ? collection.pathname : `${collection.pathname}/`;
    if (!targetUrl.pathname.startsWith(collectionPath)) {
      throw accountError("resource", "The CardDAV address is outside the configured address book; Orvlet refuses it.");
    }
    return target;
  }

  private async getText(href: string): Promise<string> {
    const response = await this.request("GET", href, { maxBytes: CONTACT_LIMITS.addressObjectBytes });
    if (response.status === 401) throw accountError("auth", "The CardDAV server rejected the saved password (HTTP 401).");
    if (response.status === 403) throw accountError("scope", "The CardDAV server refused this address book (HTTP 403).");
    if (response.status === 404) throw accountError("notFound", "That contact no longer exists on the CardDAV server.");
    if (response.status < 200 || response.status >= 300) throw accountError("malformed", `The CardDAV server answered GET with HTTP ${response.status}.`);
    return response.body.toString("utf8");
  }

  async listContacts(): Promise<{ contacts: RemoteContact[]; skipped: number; addressBook: CardDavAddressBook }> {
    return this.reportAll();
  }

  async search(query: string | undefined, limit: number): Promise<{ contacts: ContactSummary[]; addressBook: string; truncated: boolean; skipped: number }> {
    const listed = await this.reportAll();
    const needle = (query ?? "").trim().toLocaleLowerCase("en-US");
    const matched = listed.contacts.filter((item) => {
      if (!needle) return true;
      const contact = item.contact;
      return [
        contact.name,
        contact.organization ?? "",
        contact.title ?? "",
        ...contact.emails.map((email) => email.value),
        ...contact.phones.map((phone) => phone.value),
      ].some((value) => value.toLocaleLowerCase("en-US").includes(needle));
    });
    matched.sort((left, right) => left.contact.name.localeCompare(right.contact.name, "en", { sensitivity: "base" }));
    return {
      contacts: matched.slice(0, limit).map((item) => item.contact),
      addressBook: listed.addressBook.name,
      truncated: matched.length > limit,
      skipped: listed.skipped,
    };
  }

  /** The stable resource name of an imported contact; the same UID always maps to the same href. */
  async resourceHrefFor(uid: string): Promise<string> {
    const book = await this.resolveAddressBook();
    const name = createHash("sha256").update(uid, "utf8").digest("hex").slice(0, 24);
    return new URL(`${name}.vcf`, `${book.url.replace(/\/+$/u, "")}/`).toString();
  }

  private async put(href: string, body: string, precondition: { ifMatch?: string; ifNoneMatch?: boolean }): Promise<string | undefined> {
    const headers: Record<string, string> = { "content-type": "text/vcard; charset=utf-8" };
    if (precondition.ifMatch) headers["if-match"] = precondition.ifMatch;
    if (precondition.ifNoneMatch) headers["if-none-match"] = "*";
    if (precondition.ifMatch !== undefined && !isStrongDavEtag(precondition.ifMatch))
      throw accountError("conflict", "A strong server ETag is required; read the contact again.");
    const response = await this.request("PUT", href, { headers, body });
    if (response.status === 401) throw accountError("auth", "The CardDAV server rejected the saved password (HTTP 401). Nothing was changed.");
    if (response.status === 403) throw accountError("scope", "The CardDAV server refused this write (HTTP 403). Nothing was changed.");
    if (response.status === 404) throw accountError("notFound", "The contact or address book no longer exists. Nothing was changed.");
    if (response.status === 409 || response.status === 412) {
      throw accountError("conflict", "The contact changed on the CardDAV server after it was read, so nothing was overwritten. Search again and re-check the contact.");
    }
    if (response.status === 400 || response.status === 413 || response.status === 422) {
      throw accountError("malformed", `The CardDAV server refused the contact (HTTP ${response.status}). Nothing was changed.`);
    }
    if (response.status < 200 || response.status >= 300) {
      throw accountError("network", `The CardDAV server answered the write with HTTP ${response.status}. Nothing was retried.`);
    }
    const etag = response.headers.get("etag");
    return etag ? singleLine(etag) : undefined;
  }

  /** An ETag-guarded update of an existing resource; no read is made if the caller supplied its raw vCard. */
  async updateContact(href: string, body: string, expectedEtag: string): Promise<{ href: string; etag?: string }> {
    const book = await this.resolveAddressBook();
    const target = this.assertInside(book, href);
    const etag = await this.put(target, body, { ifMatch: expectedEtag });
    return { href: target, ...(etag ? { etag } : {}) };
  }

  /** Fetches an address object exactly as the server stored it, for a conflict-safe field update. */
  async rawContact(href: string): Promise<{ href: string; raw: string; etag?: string }> {
    const book = await this.resolveAddressBook();
    const target = this.assertInside(book, href);
    const response = await this.request("GET", target, { maxBytes: CONTACT_LIMITS.addressObjectBytes });
    if (response.status === 401) throw accountError("auth", "The CardDAV server rejected the saved password (HTTP 401).");
    if (response.status === 403) throw accountError("scope", "The CardDAV server refused this contact (HTTP 403).");
    if (response.status === 404) throw accountError("notFound", "That contact no longer exists on the CardDAV server.");
    if (response.status < 200 || response.status >= 300) throw accountError("malformed", `The CardDAV server answered GET with HTTP ${response.status}.`);
    const etag = response.headers.get("etag");
    return { href: target, raw: response.body.toString("utf8"), ...(etag ? { etag: singleLine(etag) } : {}) };
  }

  async createContact(href: string, body: string): Promise<{ href: string; etag?: string }> {
    const book = await this.resolveAddressBook();
    const target = this.assertInside(book, href);
    const etag = await this.put(target, body, { ifNoneMatch: true });
    return { href: target, ...(etag ? { etag } : {}) };
  }

}
