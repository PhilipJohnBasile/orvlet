// Public interface of the Local Host's insights report, Second look and Share my setup services
// (specs/task-history-insights.md, specs/second-look.md, specs/share-my-setup.md). Values come from the
// browser-safe contract files; the implementations read the user's files and stay out of this entry.
export { IInsightsService } from "./insights/insightsContract.js";
export type { InsightsGenerated } from "./insights/insightsContract.js";
export type { InsightsObservations, InsightsReport } from "./insights/taskHistoryInsights.js";
export { INotesService } from "./notes/notesContract.js";
export { IActivityLedgerService } from "./activity-ledger/activityLedgerContract.js";
export type { ActivityLedgerExport, ActivityLedgerQuery } from "./activity-ledger/activityLedgerContract.js";
export { IGraphMemoryService } from "./graph-memory/graphMemoryContract.js";
export type { GraphMemoryBenchmarkReport, GraphMemoryTarget, RecordedFactKind } from "./graph-memory/graphMemoryContract.js";
export { ISecondLookService } from "./second-look/secondLookContract.js";
export type { SecondLookNoteView, SecondLookState, SecondOpinionView } from "./second-look/secondLookContract.js";
export { ISetupShareService } from "./setup-share/setupShareContract.js";
export type { SetupShareItem, SetupShareTarget } from "./setup-share/setupShareContract.js";
export type { SetupShareFile, SetupSharePlan } from "./setup-share/setupShare.js";
export type { OnboardingGuide, OnboardingGuideInput } from "./setup-share/onboardingGuide.js";
// Agent-native CLI generation (specs/app-cli-generation.md): browser-safe contract only.
export { IAppCliService } from "./app-cli/appCliContract.js";
export type { AppCliPlanPreview, AppCliGenerateResult } from "./app-cli/appCliContract.js";
