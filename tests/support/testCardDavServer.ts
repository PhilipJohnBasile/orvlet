// A scripted loopback CardDAV server for tests (specs/carddav-contacts.md). It answers only the
// protocol subset Orvlet uses: PROPFIND discovery, an addressbook-query REPORT, GET, and
// ETag-guarded PUT. It never contacts another host and holds fictional contacts only.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface TestCardDavAddressBook {
  path: string;
  name: string;
}

export interface TestCardDavServer {
  baseUrl: string;
  addressBookUrl: string;
  principalPath: string;
  homePath: string;
  requests: Array<{ method: string; path: string; headers: IncomingMessage["headers"] }>;
  cards: Map<string, { raw: string; etag: string }>;
  /** Replace an address object as another client would, so an update sees a changed ETag. */
  edit(href: string, raw: string): void;
  /** The next PUT answers this status once. */
  failNextPut(status: number): void;
  setReportFailure(href: string | null): void;
  setAddressBooks(books: TestCardDavAddressBook[]): void;
  close(): Promise<void>;
}

function xmlEscape(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;").replace(/"/gu, "&quot;");
}

function multistatus(responses: string[]): string {
  return `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">${responses.join("")}</D:multistatus>`;
}

function propResponse(href: string, props: string): string {
  return `<D:response><D:href>${xmlEscape(href)}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

function etagFor(raw: string): string {
  return `"${createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 24)}"`;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function send(response: ServerResponse, status: number, body = "", headers: Record<string, string> = {}): void {
  response.writeHead(status, { "content-type": "application/xml; charset=utf-8", ...headers });
  response.end(body);
}

export async function startTestCardDavServer(options: { username: string; password: string }): Promise<TestCardDavServer> {
  const principalPath = "/principals/user/";
  const homePath = "/addressbooks/user/";
  let addressBooks: TestCardDavAddressBook[] = [{ path: `${homePath}contacts/`, name: "Fixture Contacts" }];
  const cards = new Map<string, { raw: string; etag: string }>();
  const requests: TestCardDavServer["requests"] = [];
  let nextPutFailure: number | undefined;
  let reportFailure: string | null = null;

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    const path = decodeURIComponent(url.pathname);
    requests.push({ method: request.method ?? "GET", path, headers: request.headers });
    const authorization = request.headers.authorization ?? "";
    const expected = `Basic ${Buffer.from(`${options.username}:${options.password}`, "utf8").toString("base64")}`;
    if (authorization !== expected) {
      send(response, 401, "", { "www-authenticate": 'Basic realm="Fixture"' });
      return;
    }
    const body = request.method === "PUT" ? await readBody(request) : "";

    if (request.method === "PROPFIND") {
      const depth = String(request.headers.depth ?? "0");
      if (path === "/" || path === "/dav/") {
        send(response, 207, multistatus([
          propResponse(path, `<D:resourcetype><D:collection/></D:resourcetype><D:displayname>Fixture CardDAV</D:displayname><D:current-user-principal><D:href>${principalPath}</D:href></D:current-user-principal>`),
        ]), { "content-type": "application/xml; charset=utf-8" });
        return;
      }
      if (path === principalPath) {
        send(response, 207, multistatus([
          propResponse(path, `<D:resourcetype><D:principal/></D:resourcetype><C:addressbook-home-set><D:href>${homePath}</D:href></C:addressbook-home-set>`),
        ]));
        return;
      }
      if (path === homePath) {
        const children = addressBooks.map((book) =>
          propResponse(book.path, `<D:resourcetype><D:collection/><C:addressbook/></D:resourcetype><D:displayname>${xmlEscape(book.name)}</D:displayname>`),
        );
        const own = depth === "1" ? [propResponse(homePath, "<D:resourcetype><D:collection/></D:resourcetype><D:displayname>Address books</D:displayname>")] : [];
        send(response, 207, multistatus([...own, ...children]));
        return;
      }
      const book = addressBooks.find((candidate) => candidate.path === path || path === candidate.path.replace(/\/$/u, ""));
      if (book && depth === "0") {
        send(response, 207, multistatus([
          propResponse(book.path, `<D:resourcetype><D:collection/><C:addressbook/></D:resourcetype><D:displayname>${xmlEscape(book.name)}</D:displayname>`),
        ]));
        return;
      }
      if (book && depth === "1") {
        const children = [...cards.entries()].map(([href, item]) => propResponse(href, `<D:getetag>${xmlEscape(item.etag)}</D:getetag>`));
        send(response, 207, multistatus([
          propResponse(book.path, `<D:resourcetype><D:collection/><C:addressbook/></D:resourcetype><D:displayname>${xmlEscape(book.name)}</D:displayname>`),
          ...children,
        ]));
        return;
      }
      const card = cards.get(path);
      if (card) {
        send(response, 207, multistatus([propResponse(path, `<D:getetag>${xmlEscape(card.etag)}</D:getetag>`)]));
        return;
      }
      send(response, 404);
      return;
    }

    if (request.method === "REPORT" && addressBooks.some((book) => book.path === path || path === book.path.replace(/\/$/u, ""))) {
      const responses = [...cards.entries()].map(([href, item]) =>
        href === reportFailure ? `<D:response><D:href>${xmlEscape(href)}</D:href><D:status>HTTP/1.1 503 Unavailable</D:status></D:response>` : propResponse(href, `<D:getetag>${xmlEscape(item.etag)}</D:getetag><C:address-data content-type="text/vcard" version="4.0">${xmlEscape(item.raw)}</C:address-data>`),
      );
      send(response, 207, multistatus(responses));
      return;
    }

    if (request.method === "GET") {
      const card = cards.get(path);
      if (!card) {
        send(response, 404);
        return;
      }
      send(response, 200, card.raw, { "content-type": "text/vcard; charset=utf-8", etag: card.etag });
      return;
    }

    if (request.method === "PUT") {
      if (nextPutFailure !== undefined) {
        const status = nextPutFailure;
        nextPutFailure = undefined;
        send(response, status);
        return;
      }
      const book = addressBooks.find((candidate) => path.startsWith(candidate.path));
      if (!book) {
        send(response, 403);
        return;
      }
      const existing = cards.get(path);
      const ifNoneMatch = request.headers["if-none-match"];
      const ifMatch = request.headers["if-match"];
      if (ifNoneMatch === "*" && existing) {
        send(response, 412);
        return;
      }
      if (ifMatch !== undefined && (!existing || ifMatch !== existing.etag)) {
        send(response, 412);
        return;
      }
      if (!/BEGIN:VCARD/iu.test(body) || !/END:VCARD/iu.test(body) || !/^UID:.+$/imu.test(body)) {
        send(response, 400);
        return;
      }
      const uid = /^UID:(.+)$/imu.exec(body)?.[1]?.trim();
      if (!uid) {
        send(response, 400);
        return;
      }
      const conflict = [...cards.entries()].find(([href, item]) => href !== path && new RegExp(`^UID:${uid.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "imu").test(item.raw));
      if (conflict) {
        send(response, 409, `<D:error xmlns:D="DAV:"><C:no-uid-conflict xmlns:C="urn:ietf:params:xml:ns:carddav"><D:href>${xmlEscape(conflict[0])}</D:href></C:no-uid-conflict></D:error>`);
        return;
      }
      const etag = etagFor(`${body}${randomBytes(2).toString("hex")}`);
      cards.set(path, { raw: body, etag });
      send(response, existing ? 204 : 201, "", { etag });
      return;
    }

    send(response, 405);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}/`;
  const addressBookUrl = () => new URL(addressBooks[0]!.path, baseUrl).toString();

  return {
    get baseUrl() {
      return baseUrl;
    },
    get addressBookUrl() {
      return addressBookUrl();
    },
    principalPath,
    homePath,
    requests,
    cards,
    edit(href: string, raw: string) {
      const target = href.startsWith("http") ? new URL(href).pathname : href;
      cards.set(decodeURIComponent(target), { raw, etag: etagFor(`${raw}${randomBytes(2).toString("hex")}`) });
    },
    setReportFailure(href) { reportFailure = href; },
    failNextPut(status: number) {
      nextPutFailure = status;
    },
    setAddressBooks(books: TestCardDavAddressBook[]) {
      addressBooks = books;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
  };
}
