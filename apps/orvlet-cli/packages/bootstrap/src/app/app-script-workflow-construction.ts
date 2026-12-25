import { createScriptWorkflowBridge } from "./script-workflow-methods.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";

export function createAppScriptWorkflowBridge(ports: AppConstructionAccessors): ReturnType<typeof createScriptWorkflowBridge> {
  const options = ports.options();
  const appVersion = ports.appVersion();
  const artifactStore = ports.artifactStore();
  const configResult = ports.configResult();
  const fileSystemPort = ports.fileSystemPort();
  const httpClientPort = ports.httpClientPort();
  const imageProcessorPort = ports.imageProcessorPort();
  const pdfDocumentPort = ports.pdfDocumentPort();
  const logger = ports.logger();
  const mcpPort = ports.mcpPort();
  const modelFactory = ports.modelFactory();
  const permissionService = ports.permissionService();
  const prepareUserExecutionBoundary = ports.prepareUserExecutionBoundary();
  const getRuntime = ports.getRuntime();
  const runtimeConfig = ports.runtimeConfig();
  const sessionId = ports.sessionId();
  const sessionStore = ports.sessionStore();
  const storageRoot = ports.storageRoot();
  const traceContext = ports.traceContext();
  const workingDirectory = ports.workingDirectory();
  const scriptWorkflowFacade = createScriptWorkflowBridge({
    appOptions: options,
    appVersion,
    artifactStore,
    configResult,
    fileSystemPort,
    httpClientPort,
    imageProcessorPort,
    pdfDocumentPort,
    logger,
    mcpPort,
    modelFactory,
    permissionService,
    prepareUserExecutionBoundary,
    getRuntime,
    runtimeConfig,
    sessionId,
    sessionStore,
    storageRoot,
    traceContext,
    workingDirectory,
  });

  return scriptWorkflowFacade;
}
