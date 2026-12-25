/** Train and export (specs/train-and-export.md): pure schemas and rules shared by Main and the UI. */
export * from "./addon.js";
export * from "./dataset.js";
export * from "./assistantOnlyLossRow2701.js";
export * from "./hyperparameters.js";
export * from "./continuedPretrainingRow2801.js";
export * from "./qatRow2802.js";
export * from "./jobs.js";
export * from "./memoryProfile.js";
export * from "./protocol.js";
export * from "./externalAdapterImport.js";
export * from "./adapterBundleRow2639.js";
export * from "./trainingSourcesRow2737.js";
export * from "./ggufCalibrationRow2803.js";
export * from "./decisionTrainingV153Row1431.js";
export * from "./preparation.js";
export * from "./preparationMapping.js";
export * from "./preparationAssembly.js";
export * from "./datasetDuplicates.js";
export * from "./preferenceCuration.js";
export * from "./datasetCatalogV153Row1418.js";
export * from "./syntheticRecipesV153Row1421.js";
export * from "./syntheticVerificationV153Row1548.js";
export * from "./trainingEvaluationV153Row1423.js";
export * from "./metalKernelV153Row503.js";
export * from "./audioTrainingEvidenceV153Row1558.js";
export * from "./audioTrainingV153Row1558.js";
export * from "./distributedTrainingV153Row1563.js";
export * from "./externalTrainingJobsRow1562.js";
export * from "./runnerTrainingJobsRow1562.js";
export * from "./pretrainingExperimentRow1564.js";
export * from "./structuredPruningRow1561.js";
export * from "./shortlistDrafterRow1690.js";
export * from "./temporalAdapterQualificationV153Row1560.js";
export * from "./temporalAdapterV153Row1560.js";
export * from "./temporalAdapterRoutesV153Row1560.js";
export * from "./distillationObjectiveV153Row1553.js";
export * from "./teacherDistillationV153.js";
export * from "./teacherRouteRow1554.js";
export * from "./visionLanguageTrainingV153Row1557.js";
export * from "./visionLanguageGrpoRow1635.js";
export * from "./learnedFactsRow1639.js";
export * from "./mtpAdapterTrainingRow523.js";
export * from "./modelRegistryRow1615.js";
export * from "./driftRetrainingRow1614.js";
export * from "./classicalMlRow1616.js";
export * from "./researchLibraryV153Row1613.js";
export * from "./modelLabLifecyclePersistenceRows1614-1615.js";
export * from "./retrainReplaceChainRow1614.js";
export * from "./externalRetrainHandoffRow1614.js";
export * from "./localRetrainWiringRow1614.js";
export * from "./seasonalityRow1614.js";
export * from "./registryLineageRow1615.js";
export * from "./verifierAuditRows2796-2797.js";
export * from "./difficultyBandingRow2798.js";
export * from "./tokenPreviewRow2800.js";
export * from "./modelSurgeryRow2786.js";
export * from "./verifierLabRow2796.js";
export * from "./studioPlanRow2808.js";
export * from "./studioSweepRow2810.js";
export * from "./studioBackgroundRow2809.js";
export * from "./studioLineageRow2815.js";
export * from "./studioWorkspaceRow2822.js";
export * from "./studioBuildPlanRow2823.js";
export * from "./studioLicenceRow2816.js";
export * from "./studioBundleRow2817.js";
export * from "./studioSoupRow2824.js";
export * from "./studioRouteRow2825.js";
export * from "./studioResult.js";
export * from "./studioPreflightRow2807.js";
export * from "./studioBenchmarkRow2818.js";
export * from "./studioJudgeRow2819.js";
export * from "./studioDirectionRow2806.js";
export * from "./studioXtokRow2820.js";
export * from "./studioTogetherRow2812.js";
export * from "./studioFineTuneApiRow2813.js";
export * from "./studioAsyncRlRow2821.js";
export * from "./studioBlindPanelRow2734.js";
export * from "./studioFamilyHealthRow2918.js";
export * from "./studioProjectsS1.js";
export * from "./studioRunEvalS5.js";
export * from "./studioVerifiedDataRow2742.js";
export * from "./studioOptimizeV830.js";
export * from "./modelFoundry.js";
export * from "./gemma4-studio-recipes.js";
export * from "./gemma4RecipeConfig.js";
export * from "./model-factory-gates.js";

/** Rows 2815/2816: lineage record, derived-model card and replay comparison. */
export {
  MODEL_CARD_FILE,
  MODEL_LINEAGE_FILE,
  MODEL_LINEAGE_MAX_NODES,
  buildDerivedModelCard,
  canonicalJson,
  compareLineageReplay,
  lineageGraph,
  lineageNodeId,
  lineageReplayPlan,
  modelLineageSchema,
} from "./modelLineageRows2815-2816.js";
export type {
  DerivationLicenseCheck,
  LineageReplayOutcome,
  LineageScore,
  ModelLineage,
  ModelLineageView,
} from "./modelLineageRows2815-2816.js";

/** The wind-down plan helper used by the Train card (row 2808). */
export { formatPlanDuration } from "./trainingPlanRow2808.js";

/** WIP rows 2808/2809/2815: planning, idle detection and derivation licensing. */
export {
  canonicalPlanFromEstimate,
  defaultEffectiveFlops,
  flopsPerToken,
  measuredTrainingSeconds,
  planTraining,
  calibrationFromJobs,
  compareTrainingPlan,
  totalParameters,
  trainingPlanSchema as estimatePlanSchema,
} from "./trainingPlanRow2808.js";
export type {
  CalibrationJob,
  PlanComparison,
  PlanComparisonRow,
  PlannedJob,
  TrainingCalibration,
  TrainingPlan as EstimateTrainingPlan,
} from "./trainingPlanRow2808.js";
export { BACKGROUND_ACTIVE_BELOW_SECONDS, BACKGROUND_IDLE_START_SECONDS, nextUserActive } from "./backgroundTrainingRow2809.js";
export { assessDerivationLicense } from "./modelLineageRows2815-2816.js";
export type { TrainingPlanInput } from "./trainingPlanRow2808.js";

/** Rows 2810/2815: sweep planning and license errors. */
export { planSweep, rankSweepRuns, sweepRunHyperparameters } from "./hyperparameterSweepRow2810.js";
export { derivationLicenseError } from "./modelLineageRows2815-2816.js";

/** Row 2809: background training hold reasons for the power policy. */
export { backgroundHoldReasons, backgroundHoldText } from "./backgroundTrainingRow2809.js";
