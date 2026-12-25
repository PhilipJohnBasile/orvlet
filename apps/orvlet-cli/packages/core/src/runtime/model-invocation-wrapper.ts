// Wraps a Model so every call runs inside the caller's model invocation context. A leaf module (it
// depends only on @orvlet/contracts) so tool executors can use it without importing the runtime.
import {
  getCurrentModelInvocationContext,
  runWithModelInvocationContext,
  type Model,
  type ModelContextAdmissionRequest,
  type ModelInvocationContext,
  type ModelRequest,
} from "@orvlet/contracts";

export function withModelInvocationContext(
  model: Model,
  createContext: (request: ModelRequest) => ModelInvocationContext,
): Model {
  const wrapped: Model = {
    providerId: model.providerId,
    modelId: model.modelId,
    displayName: model.displayName,
    properties: model.properties,
    optionSpecs: model.optionSpecs,
    options: model.options,
    ...(model.promptProfile === undefined ? {} : { promptProfile: model.promptProfile }),
    ...(model.localEndpoint === undefined ? {} : { localEndpoint: model.localEndpoint }),
    ...(model.toolCalling === undefined ? {} : { toolCalling: model.toolCalling }),
    ...(model.loopbackEndpoint === undefined
      ? {}
      : { loopbackEndpoint: model.loopbackEndpoint }),
    ...(model.parallelRequestLimit === undefined
      ? {}
      : { parallelRequestLimit: model.parallelRequestLimit }),
    ...(model.deferredToolActivation === undefined ? {} : { deferredToolActivation: model.deferredToolActivation }),
    ...(model.dropReasoningOnlyOrBlankAssistants === undefined
      ? {}
      : { dropReasoningOnlyOrBlankAssistants: model.dropReasoningOnlyOrBlankAssistants }),
    ...(model.hostedTools === undefined ? {} : { hostedTools: model.hostedTools }),
    ...(model.admitContext ? {
      admitContext: (request: ModelContextAdmissionRequest) =>
        runWithModelInvocationContext(
          { ...getCurrentModelInvocationContext(), ...createContext({ messages: [], abortSignal: request.abortSignal }) },
          () => model.admitContext!(request),
        ),
    } : {}),
    bind(options) {
      return withModelInvocationContext(model.bind(options), createContext);
    },
    generateText(request) {
      return runWithModelInvocationContext(
        { ...getCurrentModelInvocationContext(), ...createContext(request) },
        () => model.generateText(request),
      );
    },
    streamText(request) {
      return runWithModelInvocationContext(
        { ...getCurrentModelInvocationContext(), ...createContext(request) },
        () => model.streamText(request),
      );
    },
  };
  return Object.freeze(wrapped);
}
