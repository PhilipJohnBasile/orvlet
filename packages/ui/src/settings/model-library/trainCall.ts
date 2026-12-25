import type { TrainingRequest, TrainingResult } from "@orvlet/shared";

/** One request to Main's training service (`trainAndExport`); every Train card receives it from TrainTab. */
export type TrainCall = (request: TrainingRequest) => Promise<TrainingResult>;
