import { isStrongDavEtag } from "../dav-transport.js";
// CardDAV contacts (specs/carddav-contacts.md): the runtime-validated shapes of a contact search,
// a single contact update, and the explicit VCF/CSV import preview and export. Nothing here
// contacts a service; the Local Host validates every value again before a request or a write.
import { z } from "zod";

export const CONTACT_FORMATS = ["vcf", "csv"] as const;
export const contactFormatSchema = z.enum(CONTACT_FORMATS);
export type ContactFormat = (typeof CONTACT_FORMATS)[number];

export const CONTACT_LIMITS = {
  searchDefault: 50,
  searchMax: 100,
  emails: 20,
  phones: 20,
  nameChars: 500,
  organizationChars: 500,
  titleChars: 500,
  noteChars: 4_000,
  valueChars: 320,
  importFileBytes: 8 * 1_048_576,
  importContactsMax: 5_000,
  previewSamples: 20,
  previewLifetimeMs: 10 * 60_000,
  previewsMax: 4,
  addressObjectBytes: 262_144,
  exportBytes: 8 * 1_048_576,
} as const;

const noControl = (value: string) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const oneLine = (value: string) => !/[\r\n\u0000]/u.test(value);
const shortText = (max: number) => z.string().trim().max(max).refine(noControl, "A contact value cannot contain control characters.");

export const contactValueSchema = z
  .object({
    value: z.string().trim().min(1).max(CONTACT_LIMITS.valueChars).refine(oneLine),
    /** The vCard TYPE parameter, when the service or the imported file named one. */
    type: z.string().trim().max(80).optional(),
  })
  .strict();
export type ContactValue = z.infer<typeof contactValueSchema>;

/** One address object as search returns it (untrusted data; never a secret). */
export const contactSummarySchema = z
  .object({
    /** The address object href resolved on the account's origin. */
    id: z.string().min(1).max(1_100),
    uid: z.string().min(1).max(500),
    etag: z.string().min(1).max(500),
    name: z.string().min(1).max(CONTACT_LIMITS.nameChars),
    organization: shortText(CONTACT_LIMITS.organizationChars).optional(),
    title: shortText(CONTACT_LIMITS.titleChars).optional(),
    emails: z.array(contactValueSchema).max(CONTACT_LIMITS.emails),
    phones: z.array(contactValueSchema).max(CONTACT_LIMITS.phones),
  })
  .strict();
export type ContactSummary = z.infer<typeof contactSummarySchema>;

export const contactSearchResultSchema = z
  .object({
    operation: z.literal("contact_search"),
    addressBook: z.string().min(1).max(500),
    contacts: z.array(contactSummarySchema).max(CONTACT_LIMITS.searchMax),
    truncated: z.boolean(),
    /** Address objects the Host could not parse; their content is never shown. */
    skipped: z.number().int().nonnegative(),
  })
  .strict();
export type ContactSearchResult = z.infer<typeof contactSearchResultSchema>;

export const contactUpdateRequestSchema = z
  .object({
    operation: z.literal("contact_update"),
    /** The address object href from contact_search. */
    id: z.string().trim().min(1).max(1_100),
    /** The strong ETag from contact_search; a changed ETag is refused, never overwritten. */
    expectedEtag: z.string().trim().min(1).max(500).refine(isStrongDavEtag, "A strong server ETag is required."),
    name: z.string().trim().min(1).max(CONTACT_LIMITS.nameChars).refine(noControl),
    organization: shortText(CONTACT_LIMITS.organizationChars).optional(),
    title: shortText(CONTACT_LIMITS.titleChars).optional(),
    note: z.string().max(CONTACT_LIMITS.noteChars).refine(noControl).optional(),
    emails: z.array(contactValueSchema.shape.value).max(CONTACT_LIMITS.emails).optional(),
    phones: z.array(contactValueSchema.shape.value).max(CONTACT_LIMITS.phones).optional(),
  })
  .strict();
export type ContactUpdateRequest = z.infer<typeof contactUpdateRequestSchema>;

export const contactUpdateResultSchema = z
  .object({
    operation: z.literal("contact_update"),
    id: z.string().min(1).max(1_100),
    uid: z.string().min(1).max(500),
    /** The ETag returned by the service, when it returned one. */
    etag: z.string().min(1).max(500).optional(),
  })
  .strict();
export type ContactUpdateResult = z.infer<typeof contactUpdateResultSchema>;

export const CONTACT_IMPORT_ACTIONS = ["create", "update", "unchanged"] as const;
export const contactImportActionSchema = z.enum(CONTACT_IMPORT_ACTIONS);
export type ContactImportAction = z.infer<typeof contactImportActionSchema>;

export const contactImportSampleSchema = z
  .object({
    name: z.string().max(CONTACT_LIMITS.nameChars),
    action: contactImportActionSchema,
    emails: z.array(z.string().max(CONTACT_LIMITS.valueChars)).max(3),
  })
  .strict();
export type ContactImportSample = z.infer<typeof contactImportSampleSchema>;

/** What Settings shows before the user approves a remote write. */
export const contactImportPreviewSchema = z
  .object({
    importId: z.string().regex(/^imp-[0-9a-f]{12}$/u),
    format: contactFormatSchema,
    addressBook: z.string().min(1).max(500),
    fileName: z.string().max(260).optional(),
    total: z.number().int().nonnegative(),
    create: z.number().int().nonnegative(),
    update: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    samples: z.array(contactImportSampleSchema).max(CONTACT_LIMITS.previewSamples),
    warnings: z.array(z.string().max(500)).max(20),
  })
  .strict();
export type ContactImportPreview = z.infer<typeof contactImportPreviewSchema>;

export const contactImportResultSchema = z
  .object({
    operation: z.literal("contact_import"),
    addressBook: z.string().min(1).max(500),
    created: z.number().int().nonnegative(),
    updated: z.number().int().nonnegative(),
    unchanged: z.number().int().nonnegative(),
    conflicts: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    stopped: z.boolean(),
    messages: z.array(z.string().max(500)).max(20),
  })
  .strict();
export type ContactImportResult = z.infer<typeof contactImportResultSchema>;

export const contactExportSchema = z
  .object({
    format: contactFormatSchema,
    fileName: z.string().min(1).max(260),
    content: z.string().max(CONTACT_LIMITS.exportBytes),
    contacts: z.number().int().nonnegative(),
  })
  .strict();
export type ContactExport = z.infer<typeof contactExportSchema>;
