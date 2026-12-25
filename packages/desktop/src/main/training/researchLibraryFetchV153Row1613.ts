/**
 * The research library's network adapters (specs/model-lab-research-library.md): bounded HTTPS reads
 * plus parsers that keep only what a source actually states. Nothing here persists or decides
 * admission; the service owns that. No function here is called except from an explicit add request.
 */
import { arxivBaseId, normalizeArxivId } from "@orvlet/shared/train-and-export";

export const MAX_METADATA_BYTES = 2 * 1024 * 1024;
export const MAX_PAPER_BYTES = 64 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;

/** Refuses hosts a pasted URL must never reach from this Mac (loopback, link-local, private). */
export function assertPublicHttpsUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Enter a valid https:// URL.");
  }
  if (url.protocol !== "https:") throw new Error("Paper URLs must use https://.");
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local"))
    throw new Error("Paper URLs must name a public host, not this Mac or the local network.");
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    const privateRange =
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224;
    if (privateRange)
      throw new Error("Paper URLs must name a public host, not this Mac or the local network.");
  }
  if (
    host.startsWith("[") &&
    /(^|:)0{0,4}1?\]$/u.test(host.replace(/:/gu, ":")) &&
    (host === "[::1]" ||
      host.startsWith("[fe80") ||
      host.startsWith("[fc") ||
      host.startsWith("[fd"))
  )
    throw new Error("Paper URLs must name a public host, not this Mac or the local network.");
  return url;
}

/** One bounded HTTPS GET with manual, re-checked redirects (the dataset catalog's boundary). */
export async function fetchBounded(
  fetcher: typeof fetch,
  rawUrl: string,
  maximumBytes: number,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; contentType: string; finalUrl: string }> {
  let current = assertPublicHttpsUrl(rawUrl);
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const response = await fetcher(current.toString(), {
      method: "GET",
      headers: {
        Accept: "application/pdf, text/html, application/atom+xml, */*;q=0.5",
        "Accept-Encoding": "identity",
      },
      redirect: "manual",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
        : AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location || redirects === 5)
        throw new Error("The paper source returned too many or an invalid redirect.");
      current = assertPublicHttpsUrl(new URL(location, current).toString());
      continue;
    }
    if (response.status === 401 || response.status === 403)
      throw new Error(
        "The paper source requires access Orvlet does not have. Orvlet fetches public papers only, without accounts or cookies.",
      );
    if (response.status === 404)
      throw new Error("The paper source could not find this paper (HTTP 404).");
    if (response.status === 429)
      throw new Error("The paper source is limiting requests. Try again later.");
    if (!response.ok)
      throw new Error(`The paper source could not be read (HTTP ${response.status}).`);
    const declared = response.headers.get("content-length");
    if (declared && /^\d+$/u.test(declared) && Number(declared) > maximumBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error("The paper source response exceeds the allowed size.");
    }
    if (!response.body) throw new Error("The paper source returned an empty response.");
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const value of response.body) {
      const chunk = Buffer.from(value);
      total += chunk.byteLength;
      if (total > maximumBytes) {
        await response.body.cancel().catch(() => undefined);
        throw new Error("The paper source response exceeds the allowed size.");
      }
      chunks.push(chunk);
    }
    return {
      bytes: Buffer.concat(chunks, total),
      contentType: (response.headers.get("content-type") ?? "").toLowerCase(),
      finalUrl: current.toString(),
    };
  }
  throw new Error("The paper source returned too many redirects.");
}

export interface FetchedPaperMetadata {
  arxivId?: string;
  doi?: string;
  title?: string;
  authors?: string[];
  abstract?: string;
  publishedAt?: string;
  updatedAt?: string;
  categories?: string[];
  journalRef?: string;
  comment?: string;
  fetchedLicense?: string;
  sourceUrl?: string;
  pdfUrl?: string;
}

function decodeXml(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/gu, "$1")
    .replace(/&amp;/gu, "&")
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_, code: string) => String.fromCodePoint(Number(code)));
}

function xmlField(entry: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "u").exec(entry);
  const value = match ? decodeXml(match[1]!).replace(/\s+/gu, " ").trim() : "";
  return value || undefined;
}

/** Parses one arXiv Atom response, keeping only fields the entry states. Throws when it names no entry. */
export function parseArxivAtom(xml: string, requestedId: string): FetchedPaperMetadata {
  const entryMatch = /<entry>([\s\S]*?)<\/entry>/u.exec(xml);
  if (!entryMatch) throw new Error("arXiv returned no paper for this ID.");
  const metadata = parseArxivEntry(entryMatch[1]!);
  if (!metadata?.arxivId) throw new Error("arXiv returned an entry without a readable paper ID.");
  if (arxivBaseId(metadata.arxivId) !== arxivBaseId(requestedId))
    throw new Error("arXiv resolved a different paper than the requested ID.");
  return metadata;
}

/** Every entry of an arXiv search response, in order, skipping entries without a readable ID. */
export function parseArxivAtomEntries(xml: string, limit: number): FetchedPaperMetadata[] {
  const entries: FetchedPaperMetadata[] = [];
  for (const match of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gu)) {
    const metadata = parseArxivEntry(match[1]!);
    if (metadata?.arxivId) entries.push(metadata);
    if (entries.length >= limit) break;
  }
  return entries;
}

function parseArxivEntry(entry: string): FetchedPaperMetadata | undefined {
  const idUrl = xmlField(entry, "id");
  const entryId = idUrl
    ? normalizeArxivId(idUrl.replace(/^https?:\/\/arxiv\.org\/abs\//u, ""))
    : undefined;
  if (!entryId) return undefined;
  const authors = [
    ...entry.matchAll(/<author>[\s\S]*?<name>([\s\S]*?)<\/name>[\s\S]*?<\/author>/gu),
  ]
    .map((match) => decodeXml(match[1]!).replace(/\s+/gu, " ").trim())
    .filter(Boolean)
    .slice(0, 200);
  const categories = [...entry.matchAll(/<category[^>]*\bterm="([^"]+)"/gu)]
    .map((match) => match[1]!)
    .slice(0, 32);
  const links = [...entry.matchAll(/<link[^>]*>/gu)].map((match) => match[0]);
  const linkHref = (predicate: (tag: string) => boolean) => {
    const tag = links.find(predicate);
    return tag ? /\bhref="([^"]+)"/u.exec(tag)?.[1] : undefined;
  };
  const pdfUrl =
    linkHref((tag) => /\btitle="pdf"/u.test(tag)) ??
    linkHref((tag) => /\btype="application\/pdf"/u.test(tag));
  const licenseUrl = linkHref((tag) => /\brel="license"/u.test(tag));
  return {
    arxivId: entryId,
    ...(xmlField(entry, "title") ? { title: xmlField(entry, "title") } : {}),
    ...(authors.length ? { authors } : {}),
    ...(xmlField(entry, "summary") ? { abstract: xmlField(entry, "summary") } : {}),
    ...(xmlField(entry, "published") ? { publishedAt: xmlField(entry, "published") } : {}),
    ...(xmlField(entry, "updated") ? { updatedAt: xmlField(entry, "updated") } : {}),
    ...(categories.length ? { categories } : {}),
    ...(xmlField(entry, "arxiv:doi") ? { doi: xmlField(entry, "arxiv:doi") } : {}),
    ...(xmlField(entry, "arxiv:journal_ref")
      ? { journalRef: xmlField(entry, "arxiv:journal_ref") }
      : {}),
    ...(xmlField(entry, "arxiv:comment") ? { comment: xmlField(entry, "arxiv:comment") } : {}),
    ...(licenseUrl ? { fetchedLicense: licenseUrl } : {}),
    sourceUrl: `https://arxiv.org/abs/${entryId}`,
    ...(pdfUrl ? { pdfUrl: pdfUrl.replace(/^http:\/\//u, "https://") } : {}),
  };
}

function decodeHtml(text: string): string {
  return decodeXml(text.replace(/&nbsp;/gu, " "));
}

function metaContents(html: string, name: string): string[] {
  const values: string[] = [];
  for (const tag of html.matchAll(/<meta\b[^>]*>/giu)) {
    const nameMatch = /\bname="([^"]+)"/iu.exec(tag[0]) ?? /\bname='([^']+)'/iu.exec(tag[0]);
    if (nameMatch?.[1]?.toLowerCase() !== name) continue;
    const content =
      /\bcontent="([^"]*)"/iu.exec(tag[0])?.[1] ?? /\bcontent='([^']*)'/iu.exec(tag[0])?.[1];
    const value = content ? decodeHtml(content).replace(/\s+/gu, " ").trim() : "";
    if (value) values.push(value);
  }
  return values;
}

/** Scholarly meta tags and `<title>` only; a discovered PDF URL is metadata, never fetched here. */
export function parseHtmlPaperMetadata(html: string, sourceUrl: string): FetchedPaperMetadata {
  const title =
    metaContents(html, "citation_title")[0] ??
    (() => {
      const match = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(html);
      const value = match
        ? decodeHtml(match[1]!.replace(/<[^>]+>/gu, " "))
            .replace(/\s+/gu, " ")
            .trim()
        : "";
      return value || undefined;
    })();
  const authors = metaContents(html, "citation_author").slice(0, 200);
  const publishedAt =
    metaContents(html, "citation_publication_date")[0] ?? metaContents(html, "citation_date")[0];
  const pdfCandidate = metaContents(html, "citation_pdf_url")[0];
  return {
    ...(title ? { title } : {}),
    ...(authors.length ? { authors } : {}),
    ...(metaContents(html, "description")[0]
      ? { abstract: metaContents(html, "description")[0] }
      : {}),
    ...(publishedAt ? { publishedAt } : {}),
    ...(metaContents(html, "citation_doi")[0]
      ? { doi: metaContents(html, "citation_doi")[0] }
      : {}),
    sourceUrl,
    ...(pdfCandidate?.startsWith("https://") ? { pdfUrl: pdfCandidate } : {}),
  };
}

/** Bounded visible text of an HTML page: scripts/styles removed, tags stripped, entities decoded. */
export function htmlToText(
  html: string,
  maximumChars: number,
): { text: string; truncated: boolean } {
  const withoutCode = html
    .replace(/<script\b[\s\S]*?<\/script>/giu, " ")
    .replace(/<style\b[\s\S]*?<\/style>/giu, " ")
    .replace(/<!--[\s\S]*?-->/gu, " ");
  const text = decodeHtml(withoutCode.replace(/<[^>]+>/gu, "\n"))
    .split("\n")
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter(Boolean)
    .join("\n");
  return text.length > maximumChars
    ? { text: text.slice(0, maximumChars), truncated: true }
    : { text, truncated: false };
}

export function arxivApiUrl(arxivId: string): string {
  return `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(arxivId)}`;
}

/** What one explicit add fetched or read, before the service admits it atomically. */
export interface PaperAdmission {
  metadata: FetchedPaperMetadata;
  sourceKind: "arxiv" | "huggingface" | "url" | "local-file";
  enteredSource: string;
  pdfBytes?: Buffer;
  htmlText?: { text: string; truncated: boolean };
  entered: { title?: string; authors?: readonly string[]; license?: string; notes?: string };
}

export interface PaperFetchNetwork {
  fetch: typeof fetch;
  disposeAndWait?(): Promise<void>;
}

export function assertPdfBytes(bytes: Buffer, contentType: string): void {
  if (bytes.byteLength <= 0 || bytes.byteLength > MAX_PAPER_BYTES)
    throw new Error("The paper PDF must be between 1 byte and 64 MiB.");
  if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-")
    throw new Error(
      contentType.includes("pdf")
        ? "The fetched file is not a readable PDF."
        : "The chosen file is not a readable PDF.",
    );
}

/** Fetches one arXiv entry and its own PDF link (two bounded requests, nothing else). */
export async function fetchArxivPaper(
  network: PaperFetchNetwork,
  arxivId: string,
  enteredSource: string,
  sourceKind: "arxiv" | "huggingface",
  entered: PaperAdmission["entered"],
  signal?: AbortSignal,
): Promise<PaperAdmission> {
  try {
    const atom = await fetchBounded(
      network.fetch,
      arxivApiUrl(arxivId),
      MAX_METADATA_BYTES,
      signal,
    );
    const metadata = parseArxivAtom(atom.bytes.toString("utf8"), arxivId);
    if (!metadata.pdfUrl)
      throw new Error(
        "The arXiv entry does not carry a PDF link, so the paper file was not fetched.",
      );
    assertArxivPdfUrl(metadata.pdfUrl);
    const pdf = await fetchBounded(network.fetch, metadata.pdfUrl, MAX_PAPER_BYTES, signal);
    assertPdfBytes(pdf.bytes, pdf.contentType);
    return { metadata, sourceKind, enteredSource, pdfBytes: pdf.bytes, entered };
  } finally {
    await network.disposeAndWait?.().catch(() => undefined);
  }
}

/** Fetches exactly the entered URL once: a PDF file, or an HTML page's stated meta tags and text. */
export async function fetchGenericPaper(
  network: PaperFetchNetwork,
  url: string,
  entered: PaperAdmission["entered"] & { url: string },
  maximumTextChars: number,
  signal?: AbortSignal,
): Promise<PaperAdmission> {
  try {
    const fetched = await fetchBounded(network.fetch, url, MAX_PAPER_BYTES, signal);
    if (
      fetched.bytes.subarray(0, 5).toString("latin1") === "%PDF-" ||
      fetched.contentType.includes("application/pdf")
    ) {
      assertPdfBytes(fetched.bytes, fetched.contentType);
      return {
        metadata: { sourceUrl: fetched.finalUrl, pdfUrl: fetched.finalUrl },
        sourceKind: "url",
        enteredSource: entered.url,
        pdfBytes: fetched.bytes,
        entered,
      };
    }
    if (
      fetched.contentType.includes("text/html") ||
      fetched.contentType.includes("application/xhtml+xml")
    ) {
      if (fetched.bytes.byteLength > MAX_METADATA_BYTES)
        throw new Error("The paper web page exceeds the allowed size.");
      const html = fetched.bytes.toString("utf8");
      return {
        metadata: parseHtmlPaperMetadata(html, fetched.finalUrl),
        sourceKind: "url",
        enteredSource: entered.url,
        htmlText: htmlToText(html, maximumTextChars),
        entered,
      };
    }
    throw new Error("This URL did not return a PDF or a web page Orvlet can store as a paper.");
  } finally {
    await network.disposeAndWait?.().catch(() => undefined);
  }
}

/** The PDF link an arXiv entry carries must stay on arxiv.org over HTTPS. */
export function assertArxivPdfUrl(pdfUrl: string): void {
  const url = assertPublicHttpsUrl(pdfUrl);
  const host = url.hostname.toLowerCase();
  if (host !== "arxiv.org" && host !== "export.arxiv.org")
    throw new Error(
      "The arXiv entry's PDF link does not point at arxiv.org, so the paper file was not fetched.",
    );
}
