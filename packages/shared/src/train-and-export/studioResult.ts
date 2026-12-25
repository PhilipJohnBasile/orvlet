import type { BackgroundTrainingView } from "./studioBackgroundRow2809.js";
import type { BuildPlan } from "./studioBuildPlanRow2823.js";
import type { BundleInspection, BundleResult, RegistryEntry } from "./studioBundleRow2817.js";
import type { LicenceUse, LicenceVerdict } from "./studioLicenceRow2816.js";
import type { LineageGraph, ReplayVerdict } from "./studioLineageRow2815.js";
import type { BenchmarkRecord } from "./studioBenchmarkRow2818.js";
import type { OptimizeRecord } from "./studioOptimizeV830.js";
import type { FineTuneApiView } from "./studioFineTuneApiRow2813.js";
import type { VerifiedDataRecord } from "./studioVerifiedDataRow2742.js";
import type { AsyncRlRecord } from "./studioAsyncRlRow2821.js";
import type { FamilyHealthBoard } from "../family-health-board.js";
import type { StudioProject } from "./studioProjectsS1.js";
import type { RunEvalRecord } from "./studioRunEvalS5.js";
import type { BlindPanelRecord } from "./studioBlindPanelRow2734.js";
import type { TogetherRecord } from "./studioTogetherRow2812.js";
import type { XtokReport } from "./studioXtokRow2820.js";
import type { OverlayRecord } from "./studioDirectionRow2806.js";
import type { JudgeReport } from "./studioJudgeRow2819.js";
import type { PreflightRecord } from "./studioPreflightRow2807.js";
import type { TrainingPlan } from "./studioPlanRow2808.js";
import type { RouteEvaluation, RouteRecord } from "./studioRouteRow2825.js";
import type { SoupSweepResult } from "./studioSoupRow2824.js";
import type { SweepRecord } from "./studioSweepRow2810.js";
import type { StudioResources } from "./studioWorkspaceRow2822.js";
import type { ModelFoundryResponse } from "./modelFoundry.js";

/** The Model Studio fields of a Train result (rows 2808-2825); `TrainingResult` extends this. */
export interface StudioResultFields {
  /** Row 2813: the fine-tuning API server state and keys. */
  readonly fineTuneApi?: FineTuneApiView;
  /** Row 2742: the verified data just built, or every saved build. */
  readonly verifiedData?: readonly VerifiedDataRecord[];
  /** Row 2821: the asynchronous RL run just started, or every saved run. */
  readonly asyncRl?: readonly AsyncRlRecord[];
  /** Row 2734: the blind panel just started or judged, or every saved panel. */
  readonly blindPanels?: readonly BlindPanelRecord[];
  /** Studio S-1: the saved projects (Imported is computed from the Train state, not stored). */
  readonly studioProjects?: readonly StudioProject[];
  /** Studio S-5: the base-versus-adapter evaluations just run or saved. */
  readonly runEvals?: readonly RunEvalRecord[];
  /** Row 2918: the model family health board, with how many files were just imported and which were refused. */
  readonly familyHealth?: { readonly board: FamilyHealthBoard; readonly imported?: readonly string[]; readonly refused?: readonly { readonly path: string; readonly reason: string }[]; readonly folder: string };
  /** Row 2812: the batch just started, or every saved batch of jobs trained together. */
  readonly together?: readonly TogetherRecord[];
  /** Row 2820: the cross-tokenizer distillation just run, or every saved report. */
  readonly xtokReport?: XtokReport;
  readonly xtokReports?: readonly XtokReport[];
  /** Row 2806: the overlay just measured, or every saved overlay. */
  readonly overlay?: OverlayRecord;
  readonly overlays?: readonly OverlayRecord[];
  /** Row 2819: the judge report just made, or every report saved beside a model card. */
  readonly judgeReport?: JudgeReport;
  readonly judgeReports?: readonly JudgeReport[];
  /** Row 2818: the benchmark just run, or every benchmark saved beside a model card. */
  readonly benchmark?: BenchmarkRecord;
  readonly benchmarks?: readonly BenchmarkRecord[];
  readonly benchmarkSample?: { readonly path: string; readonly rows: number; readonly source: string };
  /** v830: the Optimize run just finished, or every saved run. */
  readonly optimize?: OptimizeRecord;
  readonly optimizeRuns?: readonly OptimizeRecord[];
  /** Row 2807: the pre-flight just run, or every saved pre-flight. */
  readonly preflight?: PreflightRecord;
  readonly preflights?: readonly PreflightRecord[];
  /** Row 2815: the lineage graph, the judged replays, and the replay job a `replayStep` started. */
  readonly lineage?: { readonly graph: LineageGraph; readonly replays: readonly ReplayVerdict[]; readonly replayJobId?: string };
  /** Row 2822: this Mac's memory and the engine's use beside the workspace. */
  readonly studioResources?: StudioResources;
  /** Row 2823: the pipeline proposed for a goal in words. */
  readonly buildPlan?: BuildPlan;
  /** Row 2825: saved routes, the evaluation a route just got, and the expert a prompt routes to. */
  readonly routes?: readonly RouteRecord[];
  readonly routeEvaluation?: RouteEvaluation;
  readonly routedPrompt?: { readonly domain: string; readonly adapterId: string };
  /** Row 2824: held-out loss at each soup mixing point, and the adapter id a saved soup got. */
  readonly soupSweep?: SoupSweepResult;
  readonly soupAdapterId?: string;
  /** Row 2817: a published or imported signed bundle, an inspection of one, and a registry listing. */
  readonly studioBundle?: BundleResult;
  readonly bundleInspection?: BundleInspection;
  readonly registryEntries?: readonly RegistryEntry[];
  /** Row 2816: the licence verdict of a create/export that was allowed with a warning, the stored intended use, and a generated card. */
  readonly licence?: LicenceVerdict;
  readonly licenceUse?: LicenceUse;
  readonly modelCard?: { readonly markdown: string; readonly path: string; readonly verdict: LicenceVerdict };
  /** Row 2809: idle-only background training settings and the current idle reading. */
  readonly backgroundTraining?: BackgroundTrainingView;
  /** Row 2810: sweep records (the started sweep, or every saved sweep). */
  readonly sweeps?: readonly SweepRecord[];
  /** Row 2808: the memory and time plan for a job on this Mac. */
  readonly trainingPlan?: TrainingPlan;
  /** Sovereign Model Foundry (specs/model-foundry.md): pure-CPU result for any of the 9 Foundry pillars. */
  readonly modelFoundry?: ModelFoundryResponse;
}
