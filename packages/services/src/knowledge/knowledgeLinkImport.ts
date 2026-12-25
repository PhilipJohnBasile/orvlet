// Bulk link import for knowledge collections (specs/knowledge-link-import.md, row 2380).
// The user supplies a list of http(s) URLs; each is fetched with a bounded, redirect-validated request
// and saved into a collection folder as a document the indexer already reads: HTML becomes a Markdown
// text file, PDFs and other supported documents are saved as the file itself. Every link reports its
// own result. No cookies, no credentials, no private-network addresses unless a caller opts in.
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";

export const LINK_IMPORT_MAX_BYTES = 25 * 1024 * 1024;
export const LINK_IMPORT_MAX_REDIRECTS = 5;
export const LINK_IMPORT_TIMEOUT_MS = 30_000;

export type LinkImportKind = "html" | "pdf" | "file";

export type LinkImportResult =
  | { url: string; status: "saved"; kind: LinkImportKind; path: string; bytes: number }
  | { url: string; status: "failed"; reason: string };

export interface LinkImportOptions {
  urls: readonly string[];
  /** Existing or creatable folder of the target collection. */
  destinationDir: string;
  fetchImpl?: typeof fetch;
  /** Test seam: resolves a host name to addresses. */
  resolveHost?: (host: string) => Promise<string[]>;
  /** Opt-in for loopback and private networks; default refuses them. */
  allowPrivateHosts?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const FILE_TYPES: Readonly<Record<string, string>> = {
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "application/json": ".json",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
};

/** True for loopback, link-local, private, carrier-grade NAT, unspecified and multicast addresses. */
export function isPrivateAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/gu, "").toLowerCase();
  if (isIP(bare) === 6) {
    if (bare === "::" || bare === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(bare);
    if (mapped) return isPrivateAddress(mapped[1]!);
    return /^f[cd]/u.test(bare) || /^fe[89ab]/u.test(bare) || bare.startsWith("ff");
  }
  const parts = bare.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

async function checkHost(url: URL, options: LinkImportOptions): Promise<string | undefined> {
  if (url.protocol !== "http:" && url.protocol !== "https:") return "Only http and https links can be imported.";
  if (url.username || url.password) return "Links with embedded credentials are not imported.";
  if (options.allowPrivateHosts) return undefined;
  const host = url.hostname.replace(/^\[|\]$/gu, "");
  if (host === "localhost" || host.endsWith(".localhost")) return "Local network addresses are not imported.";
  const addresses = isIP(host) ? [host] : await (options.resolveHost ?? defaultResolve)(host).catch(() => []);
  if (addresses.length === 0) return "The host name did not resolve.";
  if (addresses.some(isPrivateAddress)) return "Local network addresses are not imported.";
  return undefined;
}

async function defaultResolve(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map((entry) => entry.address);
}

function slugFor(url: URL, ext: string): string {
  const base = `${url.hostname}${url.pathname}`.replace(/[^a-z0-9]+/giu, "-").replace(/^-+|-+$/gu, "").toLowerCase().slice(0, 80) || "link";
  const hash = createHash("sha256").update(url.href).digest("hex").slice(0, 8);
  return `${base}-${hash}${ext}`;
}

/** Plain-text Markdown from HTML: drops scripts/styles, keeps headings and paragraph breaks. */
export function htmlToMarkdown(html: string): string {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(html)?.[1]?.trim();
  let text = html
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/giu, " ")
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/giu, (_m, level: string, inner: string) => `\n\n${"#".repeat(Number(level))} ${inner.replace(/<[^>]+>/gu, "").trim()}\n\n`)
    .replace(/<(br|\/p|\/div|\/li|\/tr)\b[^>]*>/giu, "\n")
    .replace(/<li\b[^>]*>/giu, "- ")
    .replace(/<[^>]+>/gu, "");
  text = text
    .replace(/&nbsp;/gu, " ").replace(/&amp;/gu, "&").replace(/&lt;/gu, "<").replace(/&gt;/gu, ">").replace(/&quot;/gu, '"').replace(/&#39;/gu, "'")
    .replace(/[ \t]+/gu, " ").replace(/ *\n */gu, "\n").replace(/\n{3,}/gu, "\n\n").trim();
  return title && !text.startsWith("#") ? `# ${title.replace(/<[^>]+>/gu, "")}\n\n${text}\n` : `${text}\n`;
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array | string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) return `The file is larger than ${Math.round(maxBytes / 1048576)} MB.`;
  if (!response.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.byteLength;
    if (total > maxBytes) return `The file is larger than ${Math.round(maxBytes / 1048576)} MB.`;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function importOne(raw: string, options: LinkImportOptions): Promise<LinkImportResult> {
  const fail = (reason: string): LinkImportResult => ({ url: raw, status: "failed", reason });
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return fail("This is not a valid link.");
  }
  const doFetch = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? LINK_IMPORT_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    let current = url;
    for (let hop = 0; ; hop += 1) {
      const blocked = await checkHost(current, options);
      if (blocked) return fail(blocked);
      const response = await doFetch(current, {
        redirect: "manual",
        credentials: "omit",
        signal: controller.signal,
        headers: { accept: "text/html,application/pdf,text/plain,*/*;q=0.5", "user-agent": "Orvlet-link-import/1" },
      });
      if (response.status >= 300 && response.status < 400 && response.headers.get("location")) {
        if (hop >= LINK_IMPORT_MAX_REDIRECTS) return fail("Too many redirects.");
        current = new URL(response.headers.get("location")!, current);
        continue;
      }
      if (!response.ok) return fail(`The server answered ${response.status}.`);
      const body = await readCapped(response, options.maxBytes ?? LINK_IMPORT_MAX_BYTES);
      if (typeof body === "string") return fail(body);
      const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      const bytes = Buffer.from(body);
      await mkdir(options.destinationDir, { recursive: true });
      if (bytes.subarray(0, 5).toString("latin1") === "%PDF-" || type === "application/pdf") {
        if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") return fail("The link says it is a PDF but the file is not.");
        const path = join(options.destinationDir, slugFor(url, ".pdf"));
        await writeFile(path, bytes);
        return { url: raw, status: "saved", kind: "pdf", path, bytes: bytes.byteLength };
      }
      if (type === "text/html" || type === "application/xhtml+xml" || (type === "" && /^\s*<(!doctype|html)/iu.test(bytes.subarray(0, 64).toString("utf8")))) {
        const markdown = htmlToMarkdown(bytes.toString("utf8"));
        const path = join(options.destinationDir, slugFor(url, ".md"));
        await writeFile(path, markdown);
        return { url: raw, status: "saved", kind: "html", path, bytes: Buffer.byteLength(markdown) };
      }
      const ext = FILE_TYPES[type];
      if (!ext) return fail(`Files of type ${type || "unknown"} are not imported.`);
      const path = join(options.destinationDir, slugFor(url, ext));
      await writeFile(path, bytes);
      return { url: raw, status: "saved", kind: "file", path, bytes: bytes.byteLength };
    }
  } catch (error) {
    return fail(controller.signal.aborted ? "The request timed out or was cancelled." : error instanceof Error ? error.message.slice(0, 200) : "The request failed.");
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

/** Imports each link in order; one failure never stops the others. */
export async function importKnowledgeLinks(options: LinkImportOptions): Promise<LinkImportResult[]> {
  const results: LinkImportResult[] = [];
  for (const raw of [...new Set(options.urls.map((entry) => entry.trim()).filter(Boolean))]) {
    results.push(await importOne(raw, options));
  }
  return results;
}
