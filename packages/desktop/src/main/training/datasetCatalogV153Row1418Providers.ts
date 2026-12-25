import { basename, extname } from "node:path";
import {
  datasetCatalogFileSchema,
  datasetCatalogInspectionSchema,
  datasetCatalogSearchItemSchema,
  type DatasetCatalogConfig,
  type DatasetCatalogFile,
  type DatasetCatalogInspection,
  type DatasetCatalogProvider,
  type DatasetCatalogSearchItem,
} from "@orvlet/shared/train-and-export";

const MAX_CATALOG_FILES = 4096;
const MAX_CONFIGS = 256;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const IMMUTABLE_REVISION = /^[a-f0-9]{40}$/u;
const HOSTS: Record<DatasetCatalogProvider, readonly string[]> = {
  huggingface: ["huggingface.co", "hf.co"],
  modelscope: ["modelscope.cn", "modelscope.ai"],
};

export interface ProviderFile extends DatasetCatalogFile {
  readonly config?: string;
  readonly split?: string;
}

interface ModelScopeEnvelope {
  payload: Record<string, unknown>;
  raw: Record<string, unknown>;
}

export class StaleTransferError extends Error {}

function repositoryURL(provider: DatasetCatalogProvider, path: string[], query?: Record<string, string>): string {
  const base = provider === "huggingface" ? "https://huggingface.co" : "https://www.modelscope.cn";
  const url = new URL(`/${path.map((part) => encodeURIComponent(part)).join("/")}`, base);
  for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
  return url.toString();
}

function safeProviderHost(provider: DatasetCatalogProvider, host: string): boolean {
  const normalized = host.toLowerCase().replace(/\.$/u, "");
  if ((HOSTS[provider] ?? []).some((base) => normalized === base || normalized.endsWith(`.${base}`))) return true;
  if (provider === "huggingface" && normalized.endsWith(".xethub.hf.co")) return true;
  return provider === "modelscope" && /^modelscope\.oss-[a-z0-9-]+\.aliyuncs\.com$/u.test(normalized);
}

export async function fetchProvider(fetcher: typeof fetch, provider: DatasetCatalogProvider, target: string, init: RequestInit = {}): Promise<Response> {
  let current = new URL(target);
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    if (current.protocol !== "https:" || !safeProviderHost(provider, current.hostname)) throw new Error("The provider returned an unsupported download host.");
    const response = await fetcher(current.toString(), { ...init, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get("location");
    await response.body?.cancel().catch(() => undefined);
    if (!location || redirects === 5) throw new Error("The provider returned too many or an invalid redirect.");
    current = new URL(location, current);
  }
  throw new Error("The provider returned too many redirects.");
}

function safeRepoId(repoId: string): string {
  const value = repoId.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value)) throw new Error("Choose a valid owner/name dataset identifier.");
  return value;
}

function isSHA(value: string): boolean {
  return IMMUTABLE_REVISION.test(value.toLowerCase());
}

function shaRevision(value: unknown, fallback?: string): string | undefined {
  const candidate = typeof value === "string" ? value.toLowerCase() : fallback?.toLowerCase();
  return candidate && isSHA(candidate) ? candidate : undefined;
}

function recordObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function text(value: unknown, limit = 2048): string | undefined {
  if (typeof value !== "string") return undefined;
  const result = value.trim();
  return result && result.length <= limit ? result : undefined;
}

function nonnegativeNumber(value: unknown): number | undefined {
  const candidate = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isSafeInteger(candidate) && candidate >= 0 ? candidate : undefined;
}

function jsonArrays(envelope: Record<string, unknown>, names: readonly string[]): unknown[] {
  for (const source of [envelope, recordObject(envelope.data), recordObject(envelope.Data), recordObject(envelope.payload)]) {
    if (!source) continue;
    for (const name of names) if (Array.isArray(source[name])) return source[name] as unknown[];
  }
  return [];
}

async function boundedJSON(fetcher: typeof fetch, provider: DatasetCatalogProvider, url: string): Promise<unknown> {
  return (await boundedJSONPage(fetcher, provider, url)).body;
}

/** One bounded JSON response plus the provider's `Link: <...>; rel="next"` continuation, if any. */
async function boundedJSONPage(fetcher: typeof fetch, provider: DatasetCatalogProvider, url: string): Promise<{ body: unknown; next?: string }> {
  const response = await fetchProvider(fetcher, provider, url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw await responseError(response, provider, "request");
  const next = nextLink(response.headers.get("link"), url);
  const body = await readResponseBytes(response, MAX_METADATA_BYTES);
  try { return { body: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)) as unknown, ...(next ? { next } : {}) }; }
  catch { throw new Error(`${providerLabel(provider)} returned unreadable dataset metadata.`); }
}

function nextLink(header: string | null, base: string): string | undefined {
  if (!header || header.length > 8192) return undefined;
  for (const part of header.split(",")) {
    const match = /^\s*<([^>]+)>\s*;(.*)$/u.exec(part);
    if (match && /\brel="?next"?/u.test(match[2]!)) return new URL(match[1]!, base).toString();
  }
  return undefined;
}

export async function responseError(response: Response, provider: DatasetCatalogProvider, action: string): Promise<Error> {
  if (response.status === 401 || response.status === 403) return new Error(`${providerLabel(provider)} requires access to this dataset. Orvlet currently browses public datasets only.`);
  if (response.status === 404) return new Error(`${providerLabel(provider)} could not find this dataset, revision, split, or file.`);
  if (response.status === 429) return new Error(`${providerLabel(provider)} is limiting requests. Try again later.`);
  return new Error(`${providerLabel(provider)} could not ${action} (HTTP ${response.status}).`);
}

export async function readResponseBytes(response: Response, maximumBytes: number): Promise<Buffer> {
  const declared = safeContentLength(response.headers.get("content-length"));
  if (declared !== undefined && declared > maximumBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("The provider response exceeds the allowed size.");
  }
  if (!response.body) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const value of response.body) {
    const chunk = Buffer.from(value);
    total += chunk.byteLength;
    if (total > maximumBytes) {
      await response.body.cancel().catch(() => undefined);
      throw new Error("The provider response exceeds the allowed size.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function safeContentLength(value: string | null): number | undefined {
  if (!value || !/^\d+$/u.test(value)) return undefined;
  const size = Number(value);
  return Number.isSafeInteger(size) && size >= 0 ? size : undefined;
}

function providerLabel(provider: DatasetCatalogProvider): string {
  return provider === "huggingface" ? "Hugging Face" : "ModelScope";
}

export async function searchDatasets(fetcher: typeof fetch, provider: DatasetCatalogProvider, query: string, page: number): Promise<DatasetCatalogSearchItem[]> {
  const boundedPage = Math.max(1, Math.min(100, page));
  const url = provider === "huggingface"
    ? repositoryURL(provider, ["api", "datasets"], { search: query.trim(), limit: "20", sort: "downloads", direction: "-1", ...(boundedPage > 1 ? { page: String(boundedPage) } : {}) })
    : repositoryURL(provider, ["openapi", "v1", "datasets"], { search: query.trim(), sort: "downloads", page_size: "20", page_number: String(boundedPage) });
  const payload = await boundedJSON(fetcher, provider, url);
  const raw = recordObject(payload);
  const candidates = Array.isArray(payload)
    ? payload
    : jsonArrays(raw ?? {}, ["datasets", "Datasets", "models", "Models", "items", "Items", "list", "List"]);
  if (candidates.length > 1000) throw new Error(`${providerLabel(provider)} returned an oversized dataset search result.`);
  const items: DatasetCatalogSearchItem[] = [];
  for (const candidate of candidates) {
    const item = recordObject(candidate);
    if (!item) continue;
    const repoId = text(item.id ?? item.Id ?? item.Path ?? item.path ?? item.repo_id ?? item.repoId, 256);
    if (!repoId || !safeRepoIdValue(repoId)) continue;
    const cardData = recordObject(item.cardData ?? item.card_data);
    const gated = item.gated === true || item.private === true || item.visibility === "private" || item.visibility === "internal";
    if (gated) continue;
    items.push(datasetCatalogSearchItemSchema.parse({
      provider,
      repoId,
      ...(text(item.description ?? item.Description, 1000) ? { description: text(item.description ?? item.Description, 1000) } : {}),
      ...(nonnegativeNumber(item.downloads ?? item.Downloads) !== undefined ? { downloads: nonnegativeNumber(item.downloads ?? item.Downloads) } : {}),
      ...(nonnegativeNumber(item.likes ?? item.Likes) !== undefined ? { likes: nonnegativeNumber(item.likes ?? item.Likes) } : {}),
      ...(text(item.lastModified ?? item.last_modified ?? item.LastUpdatedTime, 80) ? { lastModified: text(item.lastModified ?? item.last_modified ?? item.LastUpdatedTime, 80) } : {}),
      ...(text(cardData?.license ?? item.license ?? item.License, 128) ? { license: text(cardData?.license ?? item.license ?? item.License, 128) } : {}),
    }));
    if (items.length === 20) break;
  }
  return items;
}

function safeRepoIdValue(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value);
}

export function datasetFileURL(provider: DatasetCatalogProvider, repoId: string, revision: string, filePath: string): string {
  safeRepoId(repoId);
  if (!isSHA(revision)) throw new Error("Dataset file requests require an immutable 40-character commit.");
  const path = filePath.split("/");
  if (!isSafeRepoFilePath(filePath)) throw new Error("Choose a file inside the selected dataset revision.");
  return provider === "huggingface"
    ? repositoryURL(provider, ["datasets", ...repoId.split("/"), "resolve", revision, ...path])
    : repositoryURL(provider, ["api", "v1", "datasets", ...repoId.split("/"), "repo"], { Revision: revision, FilePath: filePath });
}

function isSafeRepoFilePath(path: string): boolean {
  return !path.startsWith("/") && !path.includes("\\") && path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !part.split("").some((character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  }));
}

export async function inspectDataset(fetcher: typeof fetch, provider: DatasetCatalogProvider, inputRepoId: string, requestedRevision: string): Promise<DatasetCatalogInspection> {
  const repoId = safeRepoId(inputRepoId);
  const revision = requestedRevision.trim();
  if (!revision || revision.length > 256) throw new Error("Choose a branch, tag, or commit to inspect.");
  const inspection = provider === "huggingface"
    ? await inspectHuggingFace(fetcher, repoId, revision)
    : await inspectModelScope(fetcher, repoId, revision);
  if (isSHA(revision) && inspection.revision !== revision.toLowerCase()) {
    throw new StaleTransferError("The provider resolved a different commit than the selected immutable revision.");
  }
  return inspection;
}

async function inspectHuggingFace(fetcher: typeof fetch, repoId: string, requestedRevision: string): Promise<DatasetCatalogInspection> {
  const url = repositoryURL("huggingface", ["api", "datasets", ...repoId.split("/"), "revision", requestedRevision]);
  const payload = recordObject(await boundedJSON(fetcher, "huggingface", url));
  if (!payload || text(payload.id, 256) !== repoId) throw new Error("Hugging Face did not return the selected dataset repository.");
  const revision = shaRevision(payload.sha);
  if (!revision) throw new Error("Hugging Face did not resolve this dataset to an immutable commit.");
  assertRequestedCommit(requestedRevision, revision);
  // The revision summary lists names only; the tree of that exact commit carries sizes and digests.
  const rawFiles: unknown[] = [];
  let next: string | undefined = repositoryURL("huggingface", ["api", "datasets", ...repoId.split("/"), "tree", revision], { recursive: "true" });
  for (let page = 0; next; page += 1) {
    if (page >= Math.ceil(MAX_CATALOG_FILES / 1000) + 1) throw new Error("Hugging Face returned too many file-list pages for this revision.");
    const result: { body: unknown; next?: string } = await boundedJSONPage(fetcher, "huggingface", next);
    if (!Array.isArray(result.body)) throw new Error("Hugging Face did not return a file list for this dataset revision.");
    rawFiles.push(...result.body);
    if (rawFiles.length > MAX_CATALOG_FILES) throw new Error("Hugging Face did not return a bounded file list for this revision.");
    next = result.next;
  }
  const files = rawFiles.map((raw) => parseHuggingFaceFile(raw)).filter((file): file is ProviderFile => file !== undefined);
  const card = recordObject(payload.cardData ?? payload.card_data);
  const license = text(card?.license, 128);
  const configs = makeConfigs(files);
  return datasetCatalogInspectionSchema.parse({ provider: "huggingface", repoId, requestedRevision, revision, ...(license ? { license } : {}), files, configs });
}

function parseHuggingFaceFile(value: unknown): ProviderFile | undefined {
  const item = recordObject(value);
  if (!item) return undefined;
  const type = text(item.type, 20);
  if (type && type !== "file") return undefined;
  const path = text(item.path ?? item.rfilename, 2048);
  if (!path || !isSafeRepoFilePath(path)) return undefined;
  const lfs = recordObject(item.lfs);
  const lfsOID = text(lfs?.oid, 128)?.replace(/^sha256:/u, "").toLowerCase();
  // Without LFS the tree's oid is the git blob id of the content itself; with LFS it names the pointer.
  const blobOID = lfs ? undefined : text(item.oid, 64)?.toLowerCase();
  const sizeBytes = nonnegativeNumber(lfs?.size ?? item.size);
  const parsed = datasetCatalogFileSchema.safeParse({
    path,
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
    ...(lfsOID && /^[a-f0-9]{64}$/u.test(lfsOID) ? { sha256: lfsOID } : {}),
    ...(blobOID && IMMUTABLE_REVISION.test(blobOID) ? { gitBlobSHA1: blobOID } : {}),
  });
  if (!parsed.success) return undefined;
  const inferred = inferConfigSplit(path);
  return { ...parsed.data, ...inferred };
}

async function inspectModelScope(fetcher: typeof fetch, repoId: string, requestedRevision: string): Promise<DatasetCatalogInspection> {
  const detailsURL = repositoryURL("modelscope", ["api", "v1", "datasets", ...repoId.split("/")], { Revision: requestedRevision });
  const details = readModelScopeEnvelope(await boundedJSON(fetcher, "modelscope", detailsURL), "dataset details");
  const detailsId = text(details.payload.id ?? details.payload.Id ?? details.payload.Path ?? details.payload.path, 256);
  if (detailsId && detailsId !== repoId) throw new Error("ModelScope returned details for a different dataset.");
  const revision = await resolveModelScopeCommit(fetcher, repoId, requestedRevision);
  assertRequestedCommit(requestedRevision, revision);
  const rawFiles: unknown[] = [];
  const pageSize = 1000;
  for (let page = 1; page <= Math.ceil(MAX_CATALOG_FILES / pageSize) + 1; page += 1) {
    const filesURL = repositoryURL("modelscope", ["api", "v1", "datasets", ...repoId.split("/"), "repo", "tree"], { Revision: revision, Recursive: "true", PageNumber: String(page), PageSize: String(pageSize) });
    const filesEnvelope = readModelScopeEnvelope(await boundedJSON(fetcher, "modelscope", filesURL), "dataset file list");
    const pageFiles = jsonArrays(filesEnvelope.raw, ["Files", "files", "siblings"]);
    const shortId = text(recordObject(filesEnvelope.payload.LatestCommitter)?.ShortId, 40)?.toLowerCase();
    if (shortId && !revision.startsWith(shortId)) throw new StaleTransferError("ModelScope returned a file list for a different commit than the selected revision.");
    if (!pageFiles.length && !Array.isArray(filesEnvelope.payload.Files)) {
      if (page === 1) throw new Error("ModelScope did not return a file list for this dataset revision.");
      break;
    }
    rawFiles.push(...pageFiles);
    if (rawFiles.length > MAX_CATALOG_FILES) throw new Error("ModelScope returned too many files for this dataset revision.");
    if (pageFiles.length < pageSize) break;
  }
  const files = rawFiles.map((raw) => parseModelScopeFile(raw)).filter((file): file is ProviderFile => file !== undefined);
  const license = text(firstValue(details.payload, ["license", "License", "license_name", "licenseName"]), 128);
  const configs = makeConfigs(files);
  return datasetCatalogInspectionSchema.parse({ provider: "modelscope", repoId, requestedRevision, revision, ...(license ? { license } : {}), files, configs });
}

/** ModelScope's dataset details carry no commit; its commit log for the ref names the head commit. */
async function resolveModelScopeCommit(fetcher: typeof fetch, repoId: string, requestedRevision: string): Promise<string> {
  const url = repositoryURL("modelscope", ["api", "v1", "datasets", ...repoId.split("/"), "commits"], { Ref: requestedRevision, PageSize: "1", PageNumber: "1" });
  const envelope = readModelScopeEnvelope(await boundedJSON(fetcher, "modelscope", url), "dataset commits");
  const head = recordObject(jsonArrays(envelope.raw, ["Commit", "Commits", "commits"])[0]);
  const revision = shaRevision(head?.Id ?? head?.id);
  if (!revision) throw new Error("ModelScope did not resolve this dataset branch, tag, or commit to an immutable commit.");
  return revision;
}

function assertRequestedCommit(requestedRevision: string, revision: string): void {
  if (isSHA(requestedRevision) && revision !== requestedRevision.toLowerCase()) {
    throw new StaleTransferError("The provider resolved a different commit than the selected immutable revision.");
  }
}

function readModelScopeEnvelope(value: unknown, action: string): ModelScopeEnvelope {
  const raw = recordObject(value);
  if (!raw) throw new Error(`ModelScope returned unreadable ${action}.`);
  if (raw.success === false || raw.Success === false) {
    const message = text(raw.message ?? raw.Message, 300);
    throw new Error(`ModelScope could not return ${action}${message ? `: ${message}` : "."}`);
  }
  const payload = recordObject(raw.data) ?? recordObject(raw.Data) ?? raw;
  const code = nonnegativeNumber(raw.Code ?? raw.code);
  if (code !== undefined && code !== 200) throw new Error(`ModelScope could not return ${action}.`);
  return { payload, raw };
}

function parseModelScopeFile(value: unknown): ProviderFile | undefined {
  const item = recordObject(value);
  if (!item) return undefined;
  const path = text(item.Path ?? item.path ?? item.Name ?? item.rfilename, 2048);
  if (!path || !isSafeRepoFilePath(path)) return undefined;
  const type = text(item.Type ?? item.type, 20)?.toLowerCase();
  if (type && !["blob", "file"].includes(type)) return undefined;
  const hash = text(item.Sha256 ?? item.sha256, 128)?.toLowerCase();
  const parsed = datasetCatalogFileSchema.safeParse({
    path,
    ...(nonnegativeNumber(item.Size ?? item.size) !== undefined ? { sizeBytes: nonnegativeNumber(item.Size ?? item.size) } : {}),
    ...(hash && /^[a-f0-9]{64}$/u.test(hash) ? { sha256: hash } : {}),
  });
  if (!parsed.success) return undefined;
  return { ...parsed.data, ...inferConfigSplit(path) };
}

function firstValue(value: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) if (value[key] !== undefined) return value[key];
  return undefined;
}

const DATA_EXTENSIONS = new Set(["csv", "tsv", "json", "jsonl", "ndjson", "parquet", "arrow"]);
const SPLIT_NAMES = new Set(["train", "validation", "valid", "val", "test", "dev"]);

function inferConfigSplit(path: string): { config: string; split: string } | undefined {
  const extension = extname(path).slice(1).toLowerCase();
  if (!DATA_EXTENSIONS.has(extension)) return undefined;
  const parts = path.split("/");
  const stem = basename(path, extname(path));
  const tokens = stem.toLowerCase().split(/[._-]+/u);
  const splitToken = tokens.find((token) => SPLIT_NAMES.has(token));
  if (!splitToken) return undefined;
  const dataIndex = parts.findIndex((part) => part.toLowerCase() === "data");
  const directories = dataIndex >= 0 ? parts.slice(dataIndex + 1, -1) : parts.slice(0, -1);
  const config = directories.find((part) => !SPLIT_NAMES.has(part.toLowerCase())) ?? "default";
  return { config: config.slice(0, 256), split: splitToken === "valid" || splitToken === "val" ? "validation" : splitToken };
}

function makeConfigs(files: readonly ProviderFile[]): DatasetCatalogConfig[] {
  const configs = new Map<string, Map<string, string[]>>();
  for (const file of files) {
    if (!file.config || !file.split) continue;
    const configSplits = configs.get(file.config) ?? new Map<string, string[]>();
    const paths = configSplits.get(file.split) ?? [];
    paths.push(file.path);
    configSplits.set(file.split, paths);
    configs.set(file.config, configSplits);
  }
  return [...configs.entries()].slice(0, MAX_CONFIGS).map(([name, splits]) => ({ name, splits: [...splits.entries()].map(([splitName, paths]) => ({ name: splitName, files: paths.slice(0, MAX_CATALOG_FILES) })) }));
}

export function selectConfigFile(inspection: DatasetCatalogInspection, config: string, split: string, filePath: string): ProviderFile {
  if (!isSafeRepoFilePath(filePath)) throw new Error("Choose a file inside the selected dataset revision.");
  const option = inspection.configs.find((item) => item.name === config)?.splits.find((item) => item.name === split);
  if (!option?.files.includes(filePath)) throw new Error("The selected file is not part of this configuration and split at the pinned revision.");
  const file = inspection.files.find((item) => item.path === filePath);
  if (!file) throw new Error("The selected dataset file is not present at the pinned revision.");
  return file as ProviderFile;
}
