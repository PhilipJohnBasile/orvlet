/** The Model Studio request schemas (rows 2808-2825) as one list for the Train protocol. */
import { planTrainingRequestSchemas } from "./studioPlanRow2808.js";
import { sweepRequestSchemas } from "./studioSweepRow2810.js";
import { lineageRequestSchemas } from "./studioLineageRow2815.js";
import { licenceRequestSchemas } from "./studioLicenceRow2816.js";
import { studioRequestSchemas } from "./studioWorkspaceRow2822.js";
import { buildPlanRequestSchemas } from "./studioBuildPlanRow2823.js";
import { backgroundTrainingRequestSchemas } from "./studioBackgroundRow2809.js";
import { studioBundleRequestSchemas } from "./studioBundleRow2817.js";
import { soupRequestSchemas } from "./studioSoupRow2824.js";
import { preflightRequestSchemas } from "./studioPreflightRow2807.js";
import { benchmarkRequestSchemas } from "./studioBenchmarkRow2818.js";
import { judgeRequestSchemas } from "./studioJudgeRow2819.js";
import { directionRequestSchemas } from "./studioDirectionRow2806.js";
import { xtokRequestSchemas } from "./studioXtokRow2820.js";
import { togetherRequestSchemas } from "./studioTogetherRow2812.js";
import { fineTuneApiRequestSchemas } from "./studioFineTuneApiRow2813.js";
import { asyncRlRequestSchemas } from "./studioAsyncRlRow2821.js";
import { blindPanelRequestSchemas } from "./studioBlindPanelRow2734.js";
import { familyHealthRequestSchemas } from "./studioFamilyHealthRow2918.js";
import { studioProjectRequestSchemas } from "./studioProjectsS1.js";
import { runEvalRequestSchemas } from "./studioRunEvalS5.js";
import { verifiedDataRequestSchemas } from "./studioVerifiedDataRow2742.js";
import { routeRequestSchemas } from "./studioRouteRow2825.js";
import { optimizeRequestSchemas } from "./studioOptimizeV830.js";
import { modelFoundryRequestSchemas } from "./modelFoundry.js";

export const studioTrainRequestSchemas = [
  ...planTrainingRequestSchemas,
  ...sweepRequestSchemas,
  ...lineageRequestSchemas,
  ...licenceRequestSchemas,
  ...studioRequestSchemas,
  ...buildPlanRequestSchemas,
  ...backgroundTrainingRequestSchemas,
  ...studioBundleRequestSchemas,
  ...soupRequestSchemas,
  ...routeRequestSchemas,
  ...asyncRlRequestSchemas,
  ...blindPanelRequestSchemas,
  ...familyHealthRequestSchemas,
  ...studioProjectRequestSchemas,
  ...runEvalRequestSchemas,
  ...verifiedDataRequestSchemas,
  ...fineTuneApiRequestSchemas,
  ...togetherRequestSchemas,
  ...xtokRequestSchemas,
  ...directionRequestSchemas,
  ...judgeRequestSchemas,
  ...benchmarkRequestSchemas,
  ...optimizeRequestSchemas,
  ...preflightRequestSchemas,
  ...modelFoundryRequestSchemas,
] as const;
