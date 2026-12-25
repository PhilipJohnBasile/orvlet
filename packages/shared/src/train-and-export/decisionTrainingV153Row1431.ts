/**
 * Row 1431 decision training (specs/system-one-decision-training-v153-row-1431.md): the label
 * provenance a `decision` startTraining request must declare, and the receipt an adapter record
 * carries so the one-shot protected-test evaluation can verify it. Pure schemas; Main's
 * TrainingSupervisor owns admission, the worker owns training.
 */
import { z } from "zod";
import { orvletEngineLicenseSchema } from "../orvlet-engine.js";

export const DECISION_OBJECTIVE = "orvlet-candidate-logloss-brier-v1" as const;
export const DECISION_PROMPT_REVISION = "orvlet-systemone-labels-v1" as const;

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const boundedText = z.string().min(1).max(512);

/** The user's reviewed declaration of where the labels came from and on what rights basis. */
export const decisionLabelProvenanceSchema = z
  .object({
    rightsBasis: z.enum(["owned", "licensed"]),
    /** Required for third-party labels: the SPDX identifier of the license they were taken under. */
    spdxLicense: z.string().min(1).max(128).optional(),
    labelSource: boundedText,
    labelOwner: boundedText,
    labelMethod: boundedText,
    rightsConfirmed: z.literal(true),
    noJevOutputs: z.literal(true),
  })
  .strict()
  .superRefine((provenance, context) => {
    if (provenance.rightsBasis === "licensed" && !provenance.spdxLicense) {
      context.addIssue({ code: "custom", path: ["spdxLicense"], message: "Third-party labels need the SPDX identifier of their license." });
    }
  });
export type DecisionLabelProvenance = z.infer<typeof decisionLabelProvenanceSchema>;

/** What a finished decision adapter records: objective, prompt, base license and split hashes. */
export const decisionAdapterReceiptSchema = z
  .object({
    objective: z.literal(DECISION_OBJECTIVE),
    promptRevision: z.literal(DECISION_PROMPT_REVISION),
    brierCoefficient: z.number().finite().min(0).max(2),
    baseModelLicense: orvletEngineLicenseSchema,
    preparedManifestSHA256: digest,
    protectedTestSHA256: digest,
    provenance: decisionLabelProvenanceSchema,
  })
  .strict();
export type DecisionAdapterReceipt = z.infer<typeof decisionAdapterReceiptSchema>;

/** A base-model license record is known when it names a license outside the `unknown` category. */
export function hasKnownLicense(license: z.infer<typeof orvletEngineLicenseSchema> | null | undefined): boolean {
  return Boolean(license && license.category !== "unknown" && (license.id || license.name));
}
