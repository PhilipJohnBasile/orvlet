import { z } from "zod";

export const datasetCatalogProviderSchema = z.enum(["huggingface", "modelscope"]);
export type DatasetCatalogProvider = z.infer<typeof datasetCatalogProviderSchema>;

const repoIdSchema = z.string().trim().min(3).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/u);
const revisionSchema = z.string().trim().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u);
const filePathSchema = z.string().trim().min(1).max(2048).refine((value) => !value.startsWith("/") && !value.split("/").some((part) => part === ".." || part === "." || part === ""), "Choose a file inside the dataset repository.");
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/u);
/** Git blob object id (SHA-1 of `blob <size>\0<bytes>`) that the provider lists for a non-LFS file. */
const gitBlobSHA1Schema = z.string().regex(/^[a-f0-9]{40}$/u);
const immutableRevisionSchema = z.string().regex(/^[a-f0-9]{40}$/u);

export const datasetCatalogRequestSchemas = [
  z.object({ op: z.literal("searchDatasets"), provider: datasetCatalogProviderSchema, query: z.string().trim().min(1).max(160), page: z.number().int().min(1).max(100).optional() }).strict(),
  z.object({ op: z.literal("inspectDatasetRevision"), provider: datasetCatalogProviderSchema, repoId: repoIdSchema, revision: revisionSchema }).strict(),
  z.object({ op: z.literal("previewDatasetSplit"), provider: datasetCatalogProviderSchema, repoId: repoIdSchema, revision: immutableRevisionSchema, config: z.string().min(1).max(256), split: z.string().min(1).max(128), filePath: filePathSchema }).strict(),
  z.object({ op: z.literal("listDatasetDownloads") }).strict(),
  z.object({ op: z.literal("verifyDatasetDownload"), downloadId: z.string().regex(/^[a-f0-9]{64}$/u) }).strict(),
  z.object({ op: z.literal("downloadDatasetFile"), provider: datasetCatalogProviderSchema, repoId: repoIdSchema, revision: immutableRevisionSchema, config: z.string().min(1).max(256), split: z.string().min(1).max(128), filePath: filePathSchema }).strict(),
  z.object({ op: z.literal("cancelDatasetDownload"), downloadId: z.string().regex(/^[a-f0-9]{64}$/u) }).strict(),
] as const;

export const datasetCatalogRequestSchema = z.discriminatedUnion("op", datasetCatalogRequestSchemas);
export type DatasetCatalogRequest = z.infer<typeof datasetCatalogRequestSchema>;

export const datasetCatalogSearchItemSchema = z.object({
  provider: datasetCatalogProviderSchema,
  repoId: repoIdSchema,
  description: z.string().max(1000).optional(),
  downloads: z.number().nonnegative().optional(),
  likes: z.number().nonnegative().optional(),
  lastModified: z.string().max(80).optional(),
  license: z.string().max(128).optional(),
});
export type DatasetCatalogSearchItem = z.infer<typeof datasetCatalogSearchItemSchema>;

export const datasetCatalogFileSchema = z.object({
  path: filePathSchema,
  sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  sha256: sha256Schema.optional(),
  gitBlobSHA1: gitBlobSHA1Schema.optional(),
  config: z.string().max(256).optional(),
  split: z.string().max(128).optional(),
});
export type DatasetCatalogFile = z.infer<typeof datasetCatalogFileSchema>;

export const datasetCatalogConfigSchema = z.object({
  name: z.string().min(1).max(256),
  splits: z.array(z.object({ name: z.string().min(1).max(128), files: z.array(filePathSchema).max(4096) })).max(256),
});
export type DatasetCatalogConfig = z.infer<typeof datasetCatalogConfigSchema>;

export const datasetCatalogInspectionSchema = z.object({
  provider: datasetCatalogProviderSchema,
  repoId: repoIdSchema,
  requestedRevision: revisionSchema,
  revision: immutableRevisionSchema,
  license: z.string().max(128).optional(),
  files: z.array(datasetCatalogFileSchema).max(4096),
  configs: z.array(datasetCatalogConfigSchema).max(256),
});
export type DatasetCatalogInspection = z.infer<typeof datasetCatalogInspectionSchema>;

export const datasetCatalogPreviewSchema = z.object({
  provider: datasetCatalogProviderSchema,
  repoId: repoIdSchema,
  revision: immutableRevisionSchema,
  config: z.string().min(1).max(256),
  split: z.string().min(1).max(128),
  filePath: filePathSchema,
  columns: z.array(z.object({ name: z.string().min(1).max(256), type: z.string().max(128) })).max(256),
  rows: z.array(z.record(z.string().max(256), z.unknown())).max(20),
});
export type DatasetCatalogPreview = z.infer<typeof datasetCatalogPreviewSchema>;

export const datasetCatalogDownloadStatusSchema = z.enum(["downloading", "paused", "completed", "failed", "stale"]);
export type DatasetCatalogDownloadStatus = z.infer<typeof datasetCatalogDownloadStatusSchema>;

export const datasetCatalogDownloadSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/u),
  provider: datasetCatalogProviderSchema,
  repoId: repoIdSchema,
  revision: immutableRevisionSchema,
  config: z.string().min(1).max(256),
  split: z.string().min(1).max(128),
  filePath: filePathSchema,
  expectedBytes: z.number().int().nonnegative().max(256 * 1024 * 1024).optional(),
  expectedSHA256: sha256Schema.optional(),
  expectedGitBlobSHA1: gitBlobSHA1Schema.optional(),
  resumeETag: z.string().max(512).optional(),
  lastModified: z.string().max(80).optional(),
  receivedBytes: z.number().int().nonnegative().max(256 * 1024 * 1024),
  sha256: sha256Schema.optional(),
  status: datasetCatalogDownloadStatusSchema,
  localPath: z.string().startsWith("/").max(4096).optional(),
  error: z.string().max(1000).optional(),
  updatedAt: z.number().nonnegative(),
});
export type DatasetCatalogDownload = z.infer<typeof datasetCatalogDownloadSchema>;

export const datasetCatalogResultSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("searchDatasets"), items: z.array(datasetCatalogSearchItemSchema).max(20) }),
  z.object({ op: z.literal("inspectDatasetRevision"), inspection: datasetCatalogInspectionSchema }),
  z.object({ op: z.literal("previewDatasetSplit"), preview: datasetCatalogPreviewSchema }),
  z.object({ op: z.literal("listDatasetDownloads"), downloads: z.array(datasetCatalogDownloadSchema).max(1000) }),
  z.object({ op: z.literal("verifyDatasetDownload"), download: datasetCatalogDownloadSchema }),
  z.object({ op: z.literal("downloadDatasetFile"), download: datasetCatalogDownloadSchema }),
  z.object({ op: z.literal("cancelDatasetDownload"), download: datasetCatalogDownloadSchema }),
]);
export type DatasetCatalogResult = z.infer<typeof datasetCatalogResultSchema>;
