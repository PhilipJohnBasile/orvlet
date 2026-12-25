import {
  orvletBertPredictionWireSchema,
  orvletTextPredictionRequestSchema,
  orvletTextPredictionResultSchema,
  validateBertPrediction,
  type OrvletTextPredictionRequest,
  type OrvletTextPredictionResult,
} from "@orvlet/shared/orvlet-engine-bert-tasks";
import {
  orvletT5GenerationRequestSchema,
  orvletT5GenerationWireSchema,
  orvletT5GenerationResultSchema,
  validateT5Generation,
  type OrvletT5GenerationRequest,
  type OrvletT5GenerationResult,
} from "@orvlet/shared/orvlet-engine-t5-tasks";

export interface OrvletEngineTextTaskOperations {
  predictOrvletEngineText(
    request: OrvletTextPredictionRequest,
  ): Promise<OrvletTextPredictionResult>;
  cancelOrvletEngineTextPrediction(requestId: string): Promise<boolean>;
  generateOrvletEngineT5Text(request: OrvletT5GenerationRequest): Promise<OrvletT5GenerationResult>;
  cancelOrvletEngineT5Generation(requestId: string): Promise<boolean>;
}

/** Stateless mapping; the existing Host utility correlation owner supplies transport and cancellation. */
export interface OrvletEngineTextTaskTransport {
  request<T>(
    requestId: string,
    kind: "prediction" | "generation",
    route: string,
    body: unknown,
    validate: (value: unknown) => T,
  ): Promise<{ value: T; elapsedMs: number }>;
  cancel(requestId: string, kind: "prediction" | "generation"): Promise<boolean>;
}

export function createOrvletEngineTextTaskOperations(
  transport: OrvletEngineTextTaskTransport,
): OrvletEngineTextTaskOperations {
  return {
    async predictOrvletEngineText(raw) {
      const parsed = orvletTextPredictionRequestSchema.safeParse(raw);
      if (!parsed.success)
        throw new Error(
          parsed.error.issues[0]?.message ?? "Check the checkpoint and prediction text.",
        );
      const request = parsed.data;
      const body =
        request.task === "fill-mask"
          ? { model: request.model, task: request.task, text: request.text, top_k: request.topK }
          : {
              model: request.model,
              task: request.task,
              text: request.text,
              ...("textPair" in request && request.textPair !== undefined
                ? { text_pair: request.textPair }
                : {}),
            };
      const { value, elapsedMs } = await transport.request(
        request.requestId,
        "prediction",
        "/encoder/predict",
        body,
        (rawResponse) => {
          const parsedResult = orvletBertPredictionWireSchema.safeParse(rawResponse);
          if (!parsedResult.success || !validateBertPrediction(parsedResult.data, request))
            throw new Error(
              "The Orvlet Engine returned predictions that do not match this request.",
            );
          return parsedResult.data;
        },
      );
      return orvletTextPredictionResultSchema.parse({
        ...value,
        requestId: request.requestId,
        elapsedMs,
      });
    },
    cancelOrvletEngineTextPrediction: (id) => transport.cancel(id, "prediction"),
    async generateOrvletEngineT5Text(raw) {
      const parsed = orvletT5GenerationRequestSchema.safeParse(raw);
      if (!parsed.success)
        throw new Error(
          parsed.error.issues[0]?.message ?? "Check the original T5 checkpoint, task and text.",
        );
      const request = parsed.data;
      const { value, elapsedMs } = await transport.request(
        request.requestId,
        "generation",
        "/seq2seq/generate",
        {
          model: request.model,
          text: request.text,
          ...(request.task !== undefined ? { task: request.task } : {}),
        },
        (rawResponse) => {
          const response = orvletT5GenerationWireSchema.safeParse(rawResponse);
          if (!response.success || !validateT5Generation(response.data, request))
            throw new Error(
              "The Orvlet Engine returned generated text that does not match this request and original policy.",
            );
          return response.data;
        },
      );
      return orvletT5GenerationResultSchema.parse({
        ...value,
        requestId: request.requestId,
        elapsedMs,
      });
    },
    cancelOrvletEngineT5Generation: (id) => transport.cancel(id, "generation"),
  };
}
