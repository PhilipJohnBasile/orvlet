import { z } from "zod";

/** Explicit local publisher decisions; publisher labels are self-declared. */
export const modelSignatureDecisionSchema = z.enum(["trusted", "revoked"]);
export const modelSignatureFingerprintSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const modelSignatureRequestSchema = z.object({
  model: z.string().min(1).max(2048),
  signatureFingerprint: modelSignatureFingerprintSchema.optional(),
  signatureDecision: modelSignatureDecisionSchema.optional(),
}).strict().superRefine((value, context) => {
  if (Boolean(value.signatureDecision) !== Boolean(value.signatureFingerprint))
    context.addIssue({ code: "custom", message: "A publisher decision requires the inspected fingerprint." });
  if (value.model === "*" && value.signatureDecision === "trusted")
    context.addIssue({ code: "custom", message: "Inspect a specific signed model before trusting its publisher." });
});
export const modelPublisherViewSchema = z.object({
  fingerprint: modelSignatureFingerprintSchema,
  label: z.string().max(256),
  decision: modelSignatureDecisionSchema,
}).strict();
export const modelSignatureViewSchema = z.object({
  model: z.string().min(1).max(2048),
  status: z.enum(["unsigned", "trusted", "unknown", "revoked", "invalid"]),
  publisher: z.string().max(256).optional(),
  fingerprint: modelSignatureFingerprintSchema.optional(),
  coveredFiles: z.number().int().min(0).max(512),
  allowed: z.boolean(),
  detail: z.string().max(8192),
  publishers: z.array(modelPublisherViewSchema).max(512),
}).strict().superRefine((value, context) => {
  if (value.allowed !== (value.status === "unsigned" || value.status === "trusted"))
    context.addIssue({ code: "custom", message: "Inconsistent model signature admission result." });
  if (["trusted", "unknown", "revoked"].includes(value.status) && (!value.fingerprint || !value.publisher || value.coveredFiles === 0))
    context.addIssue({ code: "custom", message: "A signed model result must identify its publisher and covered artifacts." });
});
export type ModelSignatureRequest = z.infer<typeof modelSignatureRequestSchema>;
export type ModelSignatureView = z.infer<typeof modelSignatureViewSchema>;
