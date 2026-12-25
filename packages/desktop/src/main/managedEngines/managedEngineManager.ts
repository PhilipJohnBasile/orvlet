import { retainFailedLlmsterBuild } from "./managedLlmsterRecipe.js";
import { prepareLlmsterModel, waitForLlmsterReady } from "./managedLlmsterRuntime.js";
import { validateMistralModel, ensureMistralRuntime } from "./managedMistralRuntime.js";
import { randomUUID } from "node:crypto";
import { externalEngineRequestSchema, externalEngineConfirmSchema, type ExternalEnginePreview, type ExternalEngineInventory } from "@orvlet/shared/managed-engine-installs";
import { inventoryExternalEngines, externalCopyView, type ExternalInstallation } from "./externalEngineInventory.js";
import { checkExternalRelease, externalSeal, externalUpdatePreview } from "./externalEngineUpdates.js";
import { runOwnedStep } from "./managedEngineProcess.js";
import { readManagedEngineChannels, writeManagedEngineChannel } from "./managedEngineChannels.js";
import { readActiveManagedEngine, writeActiveManagedEngine } from "./managedEngineActive.js";
import { inspectManagedEngineHealth } from "./managedEngineHealth.js";
import { ORVLET_VERSION, ORVLET_COMMIT } from "@orvlet/shared";
import { checkOfficialEngineRelease, compareEngineVersions, revalidateOfficialEngineRelease } from "./managedEngineUpdates.js";
import type { ManagedEngineReleaseCheck, ManagedEngineUpdateRow, ManagedEngineReleaseChannel } from "@orvlet/shared/managed-engine-installs";
import { prepareSglangRuntime, validateSglangModel } from "./managedSglangRuntime.js";
import { createVllmIpc, prepareVllmLogging } from "./managedVllmMetalRuntime.js";
import { validateMlxServeModel, ensureMlxServeRuntime } from "./managedMlxServeRuntime.js";
/* eslint-disable max-lines -- Existing file is slightly over the 400-line guidance; splitting it is a separate refactor. */
/**
 * Managed external engine installs (specs/managed-engine-installs-row-1631.md). Electron Main
 * owns this one manager for the whole app: it is the single owner of every engine's install
 * record and of the engine process it starts. Operations (install, update, rollback, model
 * choice, start, stop) run one at a time on one promise chain; status changes go to `onStatus`.
 * Nothing runs at launch, on a timer or after an exit; explicit Check for updates reads official metadata. Other remote network use is the source fetch
 * (and recipe dependencies, including Ollama Go modules) of an Install or Update the user pressed, plus loopback requests to the
 * engine's own port.
 */
import { rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { totalmem, release } from "node:os";
import { findGgufProjector, fittedManagedContext, readGgufGeometry } from "./ggufContextFit.js";
import { createOperationLog, type OperationLog } from "./managedEngineLog.js";
import { createManagedEngineOpeners } from "./managedEngineOpeners.js";
import {
  MANAGED_ENGINE_INCOMPLETE_MARKER,
  MANAGED_ENGINE_RECIPES,
  MANAGED_ENGINE_COMPARATORS,
  managedEngineCompatibility,
  managedEngineRequestSchema,
  managedEngineChannelRequestSchema,
  managedEngineReleaseRequestSchema,
  managedEngineRevisionRequestSchema,
  managedEngineSetActiveRequestSchema,
  type ManagedEngineActiveTarget,
  type ManagedEngineBuild,
  type ManagedEngineId,
  type ManagedEngineInstallPreview,
  type ManagedEngineRecipe,
  type ManagedEngineRecord,
  type ManagedEngineRevision,
  type ManagedEnginesStatus,
} from "@orvlet/shared/managed-engine-installs";
import {
  buildManagedEngine,
  defaultIsExecutable,
  findAllExecutables,
  managedEngineExecutable,
  planManagedEngineSteps,
  type ManagedEngineTools,
} from "./managedEngineInstaller.js";
import { ManagedEngineCancelled, OutputTail, within } from "./managedEngineProcess.js";
import { spawnManagedEngineServer } from "./managedEngineServer.js";
import { buildManagedEnginePreview, resolveManagedEngineTools } from "./managedEngineSetup.js";
import {
  MANAGED_ENGINE_HOST,
  managedEngineStartCommand,
  managedEngineStatusView,
  waitForManagedEngineReady,
  type EngineState,
} from "./managedEngineStatusView.js";
import { createManagedEngineStore, type ManagedEngineStore } from "./managedEngineStore.js";
import type { ManagedEngineManager, ManagedEngineManagerDependencies } from "./managedEngineContract.js";
import { createManagedEngineLaunchAdmission } from "./managedEngineLaunchAdmission.js";
import { removeValidatedBuild, validateRemovalBuild, validateRemovalRoot } from "./managedEngineRemoval.js";
import { prepareOllamaBuild, ensureOllamaDataDirectories } from "./managedOllamaPaths.js";
import { recoverRecordedOllamaBuilds, recordedOllamaFinalizationPending, OLLAMA_FINALIZATION_PENDING } from "./managedOllamaRecovery.js";
import { ensureMtplxRuntime, validateMtplxModel } from "./managedMtplxRuntime.js";
import { ensureRapidRuntime, validateRapidModel } from "./managedRapidRuntime.js";
import { ensureOmlxRuntime } from "./managedOmlxRuntime.js";
import { ownsOllamaListener } from "./managedOllamaListener.js";
import { loadManagedEngineRecord } from "./managedEngineRecord.js";
import { portAnswers as defaultPortAnswers } from "../ollamaManagedServerSetup.js";

export { MANAGED_ENGINE_HOST } from "./managedEngineStatusView.js";
const READY_TIMEOUT_MS = 180_000;
const STOP_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 500;

export type { ManagedEngineManager, ManagedEngineManagerDependencies } from "./managedEngineContract.js";

export function createManagedEngineManager(dependencies: ManagedEngineManagerDependencies): ManagedEngineManager {
  const store: ManagedEngineStore = createManagedEngineStore(dependencies.root);
  const log = dependencies.logger;
  const isExecutable = dependencies.isExecutable ?? defaultIsExecutable;
  const readEnvironment = dependencies.readEnvironment ?? (async () => process.env);
  const fetchImpl = dependencies.fetchImpl ?? globalThis.fetch;
  const ownsListener = dependencies.ownsListener ?? ownsOllamaListener;
  const portFor = dependencies.portFor ?? ((recipe: ManagedEngineRecipe) => recipe.port);
  const readyTimeoutMs = dependencies.readyTimeoutMs ?? READY_TIMEOUT_MS;
  const stopTimeoutMs = dependencies.stopTimeoutMs ?? STOP_TIMEOUT_MS;
  const pollIntervalMs = dependencies.pollIntervalMs ?? POLL_INTERVAL_MS;
  const recipes = dependencies.recipes ?? MANAGED_ENGINE_RECIPES;
  const managedEngineRecipe = (engine: ManagedEngineId): ManagedEngineRecipe => {
    const recipe = recipes.find((entry) => entry.engine === engine);
    if (!recipe) throw new Error("Unknown managed engine.");
    const record = engines.get(engine)?.record;
    const resolved = checkedReleases.get(engine)?.resolvedRevision;
    const revisions = [...recipe.revisions];
    for (const build of [record?.previous, record?.current]) {
      if ((build?.officialRelease || (build?.revision.startsWith("sha512-") && build.artifact?.sha512)) && build.sourceUrl === recipe.sourceUrl && !revisions.some(r=>r.commit===build.revision)) revisions.push({tag:build.tag,commit:build.revision,officialRelease:build.officialRelease,...(build.artifact?{artifact:build.artifact}:{})});
    }
    if(resolved) { const index=revisions.findIndex(r=>r.commit===resolved.commit); if(index>=0)revisions.splice(index,1); revisions.push(resolved); }
    return {...recipe,revisions};
  };
  const engines = new Map<ManagedEngineId, EngineState>(
    recipes.map((recipe) => [recipe.engine, { serverState: "stopped" }]),
  );
  const updateTargets = [...recipes.map(recipe => ({id:recipe.engine as string,name:recipe.name,recipe})), ...MANAGED_ENGINE_COMPARATORS.filter(c=>!recipes.some(r=>r.engine===c.id)).map(c=>({id:c.id,name:c.name,recipe:undefined}))];
  const checkedReleases = new Map<string, ManagedEngineReleaseCheck>();
  let externalCopies:ExternalInstallation[]=[];
  let externalInventory:ExternalEngineInventory={copies:[],errors:[]};
  const externalPreviews=new Map<string,{preview:ExternalEnginePreview;seal:string;generation:number}>();
  const externalAbort=new AbortController();
  let externalLog:OperationLog|undefined;
  const externalTail=new OutputTail(40,line=>externalLog?.write(line));
  const externalRun=async(argv:readonly string[],network=false):Promise<string>=>{
    if(disposed||externalAbort.signal.aborted)throw new Error("Orvlet is quitting.");
    if(network&&dependencies.isOffline?.())throw new Error("Offline: no external update was started.");
    const env=await readEnvironment({fresh:true});
    const home=env.HOME??process.env.HOME??"";
    const result=await runOwnedStep(argv,{env:{HOME:home,PATH:env.PATH??"/usr/bin:/bin",TMPDIR:env.TMPDIR,LANG:"en_US.UTF-8",HOMEBREW_NO_AUTO_UPDATE:"1",...(!network?{HOMEBREW_NO_INSTALL_FROM_API:"1"}:{}),HOMEBREW_NO_INSTALL_CLEANUP:"1",HOMEBREW_NO_ANALYTICS:"1",HOMEBREW_NO_ENV_HINTS:"1",UV_TOOL_DIR:join(home,".local/share/uv/tools"),UV_TOOL_BIN_DIR:join(home,".local/bin"),UV_PYTHON_DOWNLOADS:"never",UV_KEYRING_PROVIDER:"disabled"},tail:externalTail,signal:AbortSignal.any([externalAbort.signal,AbortSignal.timeout(network?15*60000:30000)]),spawnProcess:dependencies.spawnProcess,captureLimit:4*1024*1024,captureStdoutOnly:true});
    if(result.exit.code!==0)throw new Error(`External owner command failed (${result.exit.description}).`);
    return result.output;
  };
  const scanExternal=async()=>{await loadChannels();const env=await readEnvironment({fresh:true});if(!env.HOME)return {copies:[],errors:["Home directory unavailable; external inventory was not scanned."]};const inventory=await inventoryExternalEngines({home:env.HOME,run:externalRun,...dependencies.externalLocations});return {...inventory,copies:inventory.copies.map(copy=>({...copy,channel:channelChoices[copy.engine]??"stable"}))};};
  const publishExternal=(copies:ExternalInstallation[],errors:readonly string[])=>{if(disposed)return;externalCopies=copies;externalInventory={...externalInventory,copies:copies.map(externalCopyView),errors,scannedAt:new Date().toISOString()};updateRevision++;emit();};
  const externalPaths = new Map<string, readonly string[]>();
  const releaseRequests = new Map<string,number>();
  const rateLimits = new Map<string,ManagedEngineReleaseCheck>();
  let channelChoices:Record<string,ManagedEngineReleaseChannel>={};
  let channelError:string|undefined;
  let channelsLoaded=false;
  let activeEngine:ManagedEngineActiveTarget="orvlet-engine";
  let activeEngineError:string|undefined;
  let activeEngineLoaded=false;
  let metadataAbort=new AbortController();
  const loadChannels=async()=>{if(channelsLoaded)return;try{channelChoices=await readManagedEngineChannels(store.root);}catch(error){channelError=error instanceof Error?error.message:String(error);}channelsLoaded=true;};
  const loadActiveEngine=async()=>{if(activeEngineLoaded)return;try{activeEngine=await readActiveManagedEngine(store.root);}catch(error){activeEngineError=error instanceof Error?error.message:String(error);}activeEngineLoaded=true;};
  let updateRevision=0;
  let updateGeneration=0;
  let nextCheckAt=0;
  let checking=false;
  let checkPromise: Promise<ManagedEnginesStatus> | undefined;
  let disposed = false;
  let queue: Promise<unknown> = Promise.resolve();

  const stateOf = (engine: ManagedEngineId) => engines.get(engine)!;
  const serialize = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation, operation);
    queue = result.catch(() => undefined);
    return result;
  };

  const baseUrl = (recipe: ManagedEngineRecipe) => `http://${MANAGED_ENGINE_HOST}:${portFor(recipe)}`;
  const updateRows = (): ManagedEngineUpdateRow[] => [{id:"orvlet-engine",name:"Orvlet Engine",management:"bundled",state:"bundled",installed:{tag:ORVLET_VERSION,commit:ORVLET_COMMIT},externalPaths:[],message:"Bundled engine: uses this Orvlet application/source build. Update through the app/source build, not another engine release."},...updateTargets.map(target=>{
    const current=target.recipe?stateOf(target.recipe.engine).record?.current:undefined;
    const result=checkedReleases.get(target.id)??{state:"unchecked" as const,message:"Not checked. Only Check for updates contacts official metadata."};
    const comparison=current&&result.latest?(result.latest.tag===current.tag&&result.latest.commit&&result.latest.commit!==current.revision?"unknown" as const:compareEngineVersions(current.tag,result.latest.tag)):undefined;
    return {...result,...(channelError?{state:"error" as const,message:channelError}:{}),channel:channelChoices[target.id]??"stable",id:target.id,name:target.name,management:current?"managed" as const:target.recipe?"not-installed" as const:"not-managed" as const,...(current?{installed:{tag:current.tag,commit:current.revision}}:{}),...(comparison?{comparison}:{}),externalPaths:externalPaths.get(target.id)??[],...(checking?{state:"checking" as const}:{})};
  })];
  const snapshot = (): ManagedEnginesStatus => ({
    activeEngine: activeEngine !== "orvlet-engine" && (!stateOf(activeEngine)?.record?.current || stateOf(activeEngine).record?.removalPending) ? "orvlet-engine" : activeEngine,
    updates:{revision:updateRevision,checking,external:externalInventory,...(nextCheckAt?{nextCheckAt:new Date(nextCheckAt).toISOString()}:{}),rows:updateRows()},
    reviewedComparators: MANAGED_ENGINE_COMPARATORS.filter((entry) => !recipes.some((recipe) => recipe.engine === entry.id)),
    engines: recipes.map((base) => managedEngineRecipe(base.engine)).map((recipe) => managedEngineStatusView(recipe,stateOf(recipe.engine),portFor(recipe))),
  });
  const emit = () => {
    try {
      dependencies.onStatus?.(snapshot());
    } catch (error) {
      log.warn(`[managed-engines] status listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const loadRecord = async (engine: ManagedEngineId) => {
    const state = stateOf(engine);
    await loadManagedEngineRecord(engine, state, store, managedEngineRecipe(engine).name);
    if (state.record && !state.record.removalPending) {
      if (await recordedOllamaFinalizationPending(store, state.record).catch(() => false)) state.message = OLLAMA_FINALIZATION_PENDING.replace("Ollama", managedEngineRecipe(engine).name);
      else if (state.message === OLLAMA_FINALIZATION_PENDING.replace("Ollama", managedEngineRecipe(engine).name)) delete state.message;
    }
  };

  const recipeFor = (raw: unknown) => {
    const parsed = managedEngineRequestSchema.safeParse(raw);
    if (!parsed.success) throw new Error("Unknown managed engine.");
    return managedEngineRecipe(parsed.data.engine);
  };
  const revisionRequest = (raw: unknown): { recipe: ManagedEngineRecipe; revision: ManagedEngineRevision } => {
    const parsed = managedEngineRevisionRequestSchema.safeParse(raw);
    if (!parsed.success) throw new Error("Choose a resolved official release or a retained revision.");
    const revision = managedEngineRecipe(parsed.data.engine).revisions.find((entry) => entry.commit === parsed.data.revision);
    if (!revision) throw new Error("That revision has not been resolved from an official release or admitted to the reviewed list. Check the selected channel first.");
    if (parsed.data.engine === "lmstudio-llmster") {
      if ((parsed.data.channel ?? channelChoices[parsed.data.engine] ?? "stable") !== "stable") throw new Error("No compatible llmster feed for this channel.");
      return { recipe: managedEngineRecipe(parsed.data.engine), revision };
    }
    if ((parsed.data.channel && (!revision.officialRelease || revision.officialRelease.channel !== parsed.data.channel || (channelChoices[parsed.data.engine] ?? "stable") !== parsed.data.channel)) ||
      (!revision.officialRelease && (checkedReleases.has(parsed.data.engine) || Object.hasOwn(channelChoices, parsed.data.engine)))) {
      throw new Error("Check the selected official release channel before installing a historical revision.");
    }
    return { recipe: managedEngineRecipe(parsed.data.engine), revision };
  };

  const buildPreview = async (
    recipe: ManagedEngineRecipe,
    revision: ManagedEngineRevision,
  ): Promise<{ preview: ManagedEngineInstallPreview; tools: ManagedEngineTools; environment: NodeJS.ProcessEnv }> => {
    await loadRecord(recipe.engine);
    const state = stateOf(recipe.engine);
    const environment = await readEnvironment({ fresh: true });
    const tools =
      dependencies.tools ?? (await resolveManagedEngineTools(recipe, environment, isExecutable, await dependencies.developerDir?.()));
    const preview = await buildManagedEnginePreview({
      recipe,
      revision,
      record: state.record,
      damaged: state.damaged === true,
      damagedReason: state.damaged ? state.message : undefined,
      buildDirectory: store.buildDirectory(recipe.engine, revision.commit),
      engineRoot: store.root,
      tools,
      environment,
      isExecutable,
      freeBytes: await dependencies.freeBytes?.(dependencies.root),
      offline: dependencies.isOffline?.() === true,
      ...(dependencies.sourceUrlFor ? { sourceUrl: dependencies.sourceUrlFor(recipe) } : {}),
    });
    return { preview, tools, environment };
  };

  const stopServer = async (state: EngineState) => {
    const server = state.server;
    if (!server) return;
    server.stopRequested = true;
    state.serverState = "stopping";
    delete state.health;
    emit();
    await server.process.terminate(stopTimeoutMs);
    if (!server.process.exit) throw new Error("The owned engine did not exit; its installation was left in place.");
    await server.settled;
  };

  const commit = async (state: EngineState, record: ManagedEngineRecord) => {
    await store.write(record);
    state.record = record;
    delete state.health;
  };

  const recordWith = (state: EngineState, engine: ManagedEngineId, current: ManagedEngineBuild, previous: ManagedEngineBuild | undefined): ManagedEngineRecord => ({
    version: 1,
    engine,
    current,
    ...(previous ? { previous } : {}),
    ...(state.record?.modelPath ? { modelPath: state.record.modelPath } : {}),
    updatedAt: new Date().toISOString(),
  });

  const fail = (state: EngineState, reason: string, tail?: OutputTail) => {
    state.message = reason;
    state.logTail = tail?.snapshot() ?? [];
  };

  const checkTarget=async(target:typeof updateTargets[number],channel:ManagedEngineReleaseChannel,signal:AbortSignal):Promise<ManagedEngineReleaseCheck> => {
    const limited=rateLimits.get(target.id);
    if(limited?.retryAfter&&Date.now()<Date.parse(limited.retryAfter))return limited;
    const result=dependencies.isOffline?.()?{state:"offline" as const,checkedAt:new Date().toISOString(),message:"Offline: no official metadata request was sent."}:await checkOfficialEngineRelease(target.id,target.recipe,fetchImpl,channel,signal);
    if(result.retryAfter)rateLimits.set(target.id,result);
    return result;
  };

  return {
    ...createManagedEngineLaunchAdmission({ store, get recipes() {return recipes.map(r=>managedEngineRecipe(r.engine));}, stateOf: (recipe) => stateOf(recipe.engine), serialize, quitting: () => disposed, onChange: emit }),
    async start() {
      await loadChannels();
      await loadActiveEngine();
      for (const recipe of recipes) await loadRecord(recipe.engine);
    },

    refreshExternal() {
      return serialize(async()=>{if(disposed)throw new Error("Orvlet is quitting.");externalPreviews.clear();metadataAbort.abort();metadataAbort=new AbortController();updateGeneration++;checking=false;checkPromise=undefined;nextCheckAt=0;const inventory=await scanExternal();publishExternal(inventory.copies,inventory.errors);return snapshot();});
    },
    previewExternal(raw) {
      return serialize(async()=>{
        await loadChannels();if(channelError)throw new Error(channelError);
        const request=externalEngineRequestSchema.parse(raw);if(disposed||dependencies.isOffline?.())throw new Error("Offline or quitting: external update preview is unavailable.");
        const found=(await scanExternal()).copies.find(c=>c.installId===request.installId&&c.engine===request.engine);
        if(!found)throw new Error("The external installation changed or is no longer present. Refresh inventory.");
        const channel=channelChoices[found.engine]??"stable";
        const copy=await checkExternalRelease(found,channel,fetchImpl,externalAbort.signal);
        const preview=await externalUpdatePreview(copy,randomUUID(),externalRun);
        externalPreviews.clear();externalPreviews.set(preview.token,{preview,seal:externalSeal(copy),generation:updateGeneration});
        publishExternal(externalCopies.map(c=>c.installId===copy.installId?copy:c),externalInventory.errors);
        return preview;
      });
    },
    updateExternal(raw) {
      return serialize(async()=>{
        await loadChannels();if(channelError)throw new Error(channelError);
        const request=externalEngineConfirmSchema.parse(raw);const admitted=externalPreviews.get(request.token);externalPreviews.delete(request.token);
        if(!admitted||admitted.preview.installId!==request.installId||admitted.preview.engine!==request.engine||Date.parse(admitted.preview.expiresAt)<Date.now()||admitted.generation!==updateGeneration)throw new Error("External update preview expired or changed. Preview again.");
        if(disposed||dependencies.isOffline?.())throw new Error("Offline or quitting: nothing was updated.");
        const found=(await scanExternal()).copies.find(c=>c.installId===request.installId&&c.engine===request.engine);
        if(!found)throw new Error("External installation disappeared. Refresh inventory.");
        const copy=await checkExternalRelease(found,channelChoices[found.engine]??"stable",fetchImpl,externalAbort.signal);
        if(externalSeal(copy)!==admitted.seal)throw new Error("External installation, channel, dependencies or upstream target changed after preview. Preview again.");
        const replan=await externalUpdatePreview(copy,request.token,externalRun);
        if(JSON.stringify(replan.commands)!==JSON.stringify(admitted.preview.commands)||JSON.stringify(replan.ownerPlan)!==JSON.stringify(admitted.preview.ownerPlan))throw new Error("The owner update plan changed. Preview again.");
        updateGeneration++;metadataAbort.abort();metadataAbort=new AbortController();checking=false;checkPromise=undefined;
        externalTail.clear();externalLog=await createOperationLog(join(store.root,"last-external-update.log"),"External engine update");
        externalInventory={...externalInventory,operation:{installId:copy.installId,state:"updating",message:"Updating through the existing installation owner.",logTail:[]}};updateRevision++;emit();
        try{
          for(const command of replan.commands){externalTail.push(`External update: ${command.join(" ")}`);await externalRun(command,true);}
          if(copy.owner==="uv-tool")await externalRun([copy.tool!,"pip","check","--python",join(copy.location,"bin/python")]);
          const after=await scanExternal();const updated=after.copies.find(c=>c.installId===copy.installId);
          if(!updated||updated.version!==replan.targetVersion)throw new Error("Owner command finished but installed metadata does not match the requested version. Refresh and inspect the owner log.");
          externalInventory={...externalInventory,operation:{installId:copy.installId,state:"succeeded",message:`Installed ${updated.version} through ${copy.owner}. No engine was started.`,logTail:externalTail.snapshot()}};publishExternal(after.copies,after.errors);
        }catch(error){externalTail.push(error instanceof Error?error.message:String(error));externalInventory={...externalInventory,operation:{installId:copy.installId,state:"failed",message:"External owner update failed; inspect the log. No automatic rollback or retry was attempted.",logTail:externalTail.snapshot()}};const after=await scanExternal().catch(()=>({copies:externalCopies,errors:externalInventory.errors}));publishExternal(after.copies,after.errors);throw error;}
        finally{await externalLog?.close();externalLog=undefined;}
        return snapshot();
      });
    },
    checkForUpdates() {
      if (disposed) return Promise.reject(new Error("Orvlet is quitting; no update check was started."));
      if (checkPromise) return checkPromise;
      if (Date.now()<nextCheckAt) return Promise.resolve(snapshot());
      const generation=++updateGeneration;checking=true;updateRevision++;nextCheckAt=Date.now()+60000;emit();
      checkPromise=(async()=>{
        await loadChannels();
        if(channelError)throw new Error(channelError);
        const choices={...channelChoices};const signal=metadataAbort.signal;
        const requests=new Map(updateTargets.map(target=>{const request=(releaseRequests.get(target.id)??0)+1;releaseRequests.set(target.id,request);return [target.id,request];}));
        const results=new Map<string,ManagedEngineReleaseCheck>();const paths=new Map<string,readonly string[]>();
        const environment=await readEnvironment({fresh:false}).catch(()=>({}));
        const names:Readonly<Record<string,string>>={"llama.cpp":"llama-server",comfyui:"comfy",ollama:"ollama",omlx:"omlx","rapid-mlx":"rapid-mlx",mtplx:"mtplx","mlx-serve":"mlx-serve","vllm-metal":"vllm",sglang:"sglang","lmstudio-llmster":"lms","mlx-lm":"mlx_lm.server",exo:"exo",mistralrs:"mistralrs-server"};
        let cursor=0;
        await Promise.all(Array.from({length:3},async()=>{for(;;){const target=updateTargets[cursor++];if(!target)return;
          paths.set(target.id,await findAllExecutables(names[target.id]??target.id,environment,isExecutable,store.root).catch(()=>[]));
          results.set(target.id,await checkTarget(target,choices[target.id]??"stable",signal));
        }}));
        if(disposed||generation!==updateGeneration)return snapshot();
        const inventory=await serialize(scanExternal);const externalResults:ExternalInstallation[]=[];
        for(const copy of inventory.copies)externalResults.push(dependencies.isOffline?.()?{...copy,release:{state:"offline",message:"Offline: no metadata request was made."}}:await checkExternalRelease(copy,choices[copy.engine]??"stable",fetchImpl,signal));
        return serialize(async()=>{
          if(disposed||generation!==updateGeneration)return snapshot();
          externalPreviews.clear();externalCopies=externalResults;externalInventory={...externalInventory,copies:externalResults.map(externalCopyView),errors:inventory.errors,scannedAt:new Date().toISOString()};
          for(const [id,result]of results){if(requests.get(id)!==releaseRequests.get(id))continue;checkedReleases.set(id,result);externalPaths.set(id,paths.get(id)??[]);if(result.retryAfter)nextCheckAt=Math.max(nextCheckAt,Date.parse(result.retryAfter));}
          for(const recipe of recipes)await loadRecord(recipe.engine);
          checking=false;updateRevision++;emit();return snapshot();
        });
      })().finally(()=>{if(generation===updateGeneration)checkPromise=undefined;if(!disposed&&generation===updateGeneration&&checking){checking=false;updateRevision++;emit();}});
      return checkPromise;
    },

    setReleaseChannel(raw) {
      return serialize(async()=>{
        const parsed=managedEngineChannelRequestSchema.safeParse(raw);
        if(!parsed.success||!updateTargets.some(t=>t.id===parsed.data.engine)&&!externalCopies.some(c=>c.engine===parsed.data.engine))throw new Error("Choose a known engine and Stable, Preview or Nightly channel.");
        await loadChannels();if(channelError)throw new Error(channelError);
        if(engines.get(parsed.data.engine as ManagedEngineId)?.operation)throw new Error("Wait for the engine operation to finish before switching channels.");
        channelChoices=await writeManagedEngineChannel(store.root,parsed.data.engine,parsed.data.channel);
        metadataAbort.abort();metadataAbort=new AbortController();updateGeneration++;checking=false;nextCheckAt=0;checkPromise=undefined;
        externalPreviews.clear();externalCopies=externalCopies.map(c=>c.engine===parsed.data.engine?{...c,channel:parsed.data.channel,release:undefined,comparison:undefined,updateAvailable:false,updateMessage:"Channel changed. Check official releases again before previewing."}:c);externalInventory={...externalInventory,copies:externalCopies.map(externalCopyView)};
        checkedReleases.delete(parsed.data.engine);updateRevision++;emit();return snapshot();
      });
    },
    async resolveLatest(raw) {
      const parsed=managedEngineReleaseRequestSchema.safeParse(raw);
      if(!parsed.success)throw new Error("Choose a known managed engine.");
      await loadChannels();if(channelError)throw new Error(channelError);
      const target=updateTargets.find(t=>t.id===parsed.data.engine)!;
      if(disposed)throw new Error("Orvlet is quitting.");
      const prior=checkedReleases.get(target.id);
      if(prior?.retryAfter&&Date.now()<Date.parse(prior.retryAfter))throw new Error(prior.message);
      const generation=updateGeneration,channel=channelChoices[target.id]??"stable";
      const request=(releaseRequests.get(target.id)??0)+1;releaseRequests.set(target.id,request);
      const result=await checkTarget(target,channel,metadataAbort.signal);
      return serialize(async()=>{
        if(disposed||generation!==updateGeneration||request!==releaseRequests.get(target.id))throw new Error("The selected release channel or request changed. Resolve it again.");
        checkedReleases.set(target.id,result);updateRevision++;await loadRecord(parsed.data.engine);emit();
        if(!result.resolvedRevision)throw new Error(result.message);
        return snapshot();
      });
    },
    async status() {
      await loadChannels();
      await loadActiveEngine();
      for (const recipe of recipes) if (!stateOf(recipe.engine).operation) await loadRecord(recipe.engine);
      return snapshot();
    },

    async preview(raw) {
      const { recipe, revision } = revisionRequest(raw);
      return (await buildPreview(recipe, revision)).preview;
    },

    install(raw) {
      let request: { recipe: ManagedEngineRecipe; revision: ManagedEngineRevision };
      try {
        request = revisionRequest(raw);
      } catch (error) {
        return Promise.reject(error);
      }
      const { recipe, revision } = request;
      const state = stateOf(recipe.engine);
      if (state.enrolledLaunch) return Promise.reject(new Error("A memory-lease launch is starting or running. Stop it and wait for exit first."));
      if (state.operation) return Promise.reject(new Error(`${recipe.name} is already being changed.`));
      if (disposed) return Promise.reject(new Error("Orvlet is quitting; nothing was installed."));
      const abort = new AbortController();
      // A build's complete output goes to a local log file (Show full log); the row keeps the last lines.
      const logPath = join(dirname(store.buildDirectory(recipe.engine, revision.commit)), "last-install.log");
      let operationLog: OperationLog | undefined;
      const tail = new OutputTail(40, (line) => operationLog?.write(line));
      delete state.logPath;
      state.abort = abort;
      state.operation = { kind: "install", revision: revision.commit, tag: revision.tag, step: "Preparing", stepIndex: 0, stepCount: 1, startedAt: new Date().toISOString() };
      delete state.message;
      state.logTail = [];
      emit();
      return serialize(async (): Promise<ManagedEnginesStatus> => {
        let buildDirectory: string | undefined;
        try {
          if (abort.signal.aborted || disposed) throw new ManagedEngineCancelled();
          await loadRecord(recipe.engine);
          if (state.record) await recoverRecordedOllamaBuilds(store, recipe, state.record);
          const { preview, tools, environment } = await buildPreview(recipe, revision);
          if (preview.blockers.length > 0) throw new Error(preview.blockers[0]);
          if (preview.kind !== "swap" && (revision.officialRelease || recipe.engine === "lmstudio-llmster")) {
            if(channelError)throw new Error(channelError);
            if(recipe.engine === "lmstudio-llmster" && (channelChoices[recipe.engine] ?? "stable") !== "stable") throw new Error("No compatible llmster feed for this channel.");
            if(revision.officialRelease && revision.officialRelease.channel!==(channelChoices[recipe.engine]??"stable"))throw new Error("The release channel changed after preview. Resolve it again.");
            if(dependencies.isOffline?.())throw new Error("Offline: release identity cannot be revalidated. No installation was changed.");
            await revalidateOfficialEngineRelease(recipe,revision,fetchImpl,abort.signal);
          }
          if (abort.signal.aborted || disposed) throw new ManagedEngineCancelled();
          if (state.record?.removalPending) throw new Error("Finish the incomplete removal before installing this engine.");
          const old = state.record;
          if (preview.kind === "swap") {
            state.operation = { ...state.operation!, kind: "swap", step: "Switching to the kept build" };
            emit();
            for (const build of [old!.current!, old!.previous!]) await validateRemovalBuild(store, recipe, old!, build);
            if (state.server) await stopServer(state);
            await commit(state, recordWith(state, recipe.engine, {...old!.previous!,...(revision.officialRelease?{officialRelease:revision.officialRelease}:{})}, old!.current));
            log.info(`[managed-engines] ${recipe.engine} switched to the kept build ${revision.commit}`);
          } else {
            state.operation = { ...state.operation!, kind: preview.kind };
            buildDirectory = await prepareOllamaBuild(store, revision.commit, recipe.engine);
            operationLog = createOperationLog(logPath, `${recipe.name} ${revision.tag} (${revision.commit})`);
            const steps = planManagedEngineSteps(recipe, revision, buildDirectory, tools, dependencies.sourceUrlFor?.(recipe));
            log.info(`[managed-engines] ${preview.kind} ${recipe.engine} ${revision.tag} ${revision.commit}`);
            const build = await buildManagedEngine({
              recipe,
              revision,
              buildDirectory,
              steps,
              environment,
              tail,
              signal: abort.signal,
              ...(dependencies.spawnProcess ? { spawnProcess: dependencies.spawnProcess } : {}),
              onStep: (step, index, count) => {
                operationLog?.write(`== ${index + 1}/${count} ${step.label}: ${step.argv.join(" ")}`);
                state.operation = { ...state.operation!, step: step.label, stepIndex: index, stepCount: count, steps: steps.map((entry) => entry.label) };
                emit();
              },
            });
            if (abort.signal.aborted || disposed) throw new ManagedEngineCancelled();
            // The new build replaces Orvlet's running engine; it is never started on its own.
            if (state.server) await stopServer(state);
            await commit(state, recordWith(state, recipe.engine, build, old?.current));
            await (dependencies.removeIncompleteMarker ?? ((path: string) => rm(path, { force: true })))(join(buildDirectory, MANAGED_ENGINE_INCOMPLETE_MARKER));
            log.info(`[managed-engines] ${recipe.engine} ${revision.tag} installed sha256=${build.executableSha256}`);
          }
        } catch (error) {
          if (recipe.engine === "lmstudio-llmster" && buildDirectory && state.record?.current?.revision !== revision.commit && state.record?.previous?.revision !== revision.commit) await retainFailedLlmsterBuild(buildDirectory);
          if (recipe.engine !== "comfyui" && recipe.engine !== "lmstudio-llmster" && buildDirectory && state.record?.current?.revision !== revision.commit && state.record?.previous?.revision !== revision.commit) {
            await rm(buildDirectory, { recursive: true, force: true }).catch(() => undefined);
          }
          const finalizationFailed = buildDirectory !== undefined
            && state.record?.current?.installPath === buildDirectory;
          const reason = finalizationFailed
            ? `The ${recipe.name} build was recorded, but installation finalization failed. Press Start or Remove to retry safely. ${error instanceof Error ? error.message : String(error)}`
            : error instanceof ManagedEngineCancelled ? "The install was cancelled; nothing was changed." : error instanceof Error ? error.message : String(error);
          log.warn(`[managed-engines] ${recipe.engine} install failed: ${reason}`);
          operationLog?.write(`== failed: ${reason}`);
          fail(state, reason, tail);
          if (operationLog) state.logPath = logPath;
          throw new Error(reason);
        } finally {
          await operationLog?.close();
          delete state.operation;
          delete state.abort;
          emit();
        }
        // After the operation cleared: the answer must not be older than the last broadcast.
        return snapshot();
      });
    },

    async cancel(raw) {
      const recipe = recipeFor(raw);
      stateOf(recipe.engine).abort?.abort();
      return snapshot();
    },

    remove(raw) {
      let recipe: ManagedEngineRecipe;
      try { recipe = recipeFor(raw); } catch (error) { return Promise.reject(error); }
      const state = stateOf(recipe.engine);
      if (disposed) return Promise.reject(new Error("Orvlet is quitting; removal was not started."));
      if (state.enrolledLaunch) return Promise.reject(new Error("A memory-lease launch is starting or running. Stop it and wait for exit first."));
      if (state.operation) return Promise.reject(new Error(`${recipe.name} is already being changed.`));
      state.operation = { kind: "remove", revision: "", tag: "", step: "Removing managed builds", stepIndex: 0, stepCount: 1, startedAt: new Date().toISOString() };
      delete state.message;
      emit();
      return serialize(async () => {
        try {
          if (disposed) throw new Error("Orvlet is quitting; removal was not started.");
          await loadRecord(recipe.engine);
          if (state.damaged) throw new Error("Removal refused: the install record is damaged and was left in place.");
          const record = state.record;
          if (!record?.current && !record?.previous) { delete state.operation; return snapshot(); }
          await validateRemovalRoot(store, recipe);
          const builds = [record.current, record.previous].filter((build): build is ManagedEngineBuild => !!build);
          if (builds.length === 2 && builds[0]!.revision === builds[1]!.revision) throw new Error("Removal refused: current and previous identify the same build ambiguously.");
          for (const build of builds) await validateRemovalBuild(store, recipe, record, build);
          if (state.server) await stopServer(state);
          const answers = dependencies.portAnswers ?? defaultPortAnswers;
          if (await answers(MANAGED_ENGINE_HOST, portFor(recipe))) throw new Error("Removal refused: the engine port is still in use. Stop the other engine owner first.");
          // The persisted receipt prevents Start/Update after a crash or a partial deletion.
          const pending: ManagedEngineRecord = { ...record, removalPending: true, updatedAt: new Date().toISOString() };
          await store.write(pending);
          state.record = pending;
          emit();
          for (const build of builds) await removeValidatedBuild(store, recipe, pending, build);
          const retained: ManagedEngineRecord = { version: 1, engine: recipe.engine, ...(record.modelPath ? { modelPath: record.modelPath } : {}), updatedAt: new Date().toISOString() };
          await store.write(retained);
          state.record = retained;
          state.serverState = "stopped";
          delete state.projectorPath;
          delete state.message;
          delete state.health;
          if (activeEngine === recipe.engine) {
            await loadActiveEngine();
            if (!activeEngineError) {
              activeEngine = await writeActiveManagedEngine(store.root, "orvlet-engine");
            } else {
              activeEngine = "orvlet-engine";
            }
          }
        } catch (error) {
          fail(state, error instanceof Error ? error.message : String(error));
          throw error;
        } finally {
          delete state.operation;
          emit();
        }
        return snapshot();
      });
    },

    async rollback(raw) {
      const recipe = recipeFor(raw);
      return serialize(async () => {
        const state = stateOf(recipe.engine);
        await loadRecord(recipe.engine);
        const record = state.record;
        if (state.enrolledLaunch) throw new Error("A memory-lease launch is starting or running. Stop it and wait for exit first.");
        if (state.operation || record?.removalPending) throw new Error("Finish the managed-engine operation before rolling back.");
        if (!record?.current || !record.previous) throw new Error(`There is no previous ${recipe.name} build to roll back to.`);
        state.operation = { kind: "rollback", revision: record.previous.revision, tag: record.previous.tag, step: "Switching to the previous build", stepIndex: 0, stepCount: 1, startedAt: new Date().toISOString() };
        delete state.message;
        emit();
        try {
          await recoverRecordedOllamaBuilds(store, recipe, record);
          await validateRemovalBuild(store, recipe, record, record.previous);
          if (state.server) await stopServer(state);
          await commit(state, recordWith(state, recipe.engine, record.previous, record.current));
          log.info(`[managed-engines] ${recipe.engine} rolled back to ${record.previous.revision}`);
        } finally {
          delete state.operation;
          emit();
        }
        return snapshot();
      });
    },

    async chooseModel(raw) {
      const recipe = recipeFor(raw);
      if (!recipe.needsModel) throw new Error(`${recipe.name} does not need a model file.`);
      return serialize(async () => {
        const state = stateOf(recipe.engine);
        if (state.enrolledLaunch) throw new Error("A memory-lease launch is starting or running. Stop it and wait for exit first.");
        if (state.operation) throw new Error("The managed engine is being changed.");
        await loadRecord(recipe.engine);
        if (state.record?.removalPending) throw new Error("Finish the incomplete removal before choosing a model.");
        const chosen = await (dependencies.chooseModelFile?.(recipe.engine) ?? Promise.resolve(undefined));
        if (!chosen) return snapshot();
        if (recipe.engine === "mistralrs" || recipe.engine === "lmstudio-llmster") await validateMistralModel(chosen, await dependencies.modelLibraryRoots?.() ?? []);
        else if (recipe.engine === "sglang") await validateSglangModel(chosen, await dependencies.modelLibraryRoots?.() ?? []);
        else if ((recipe.engine === "mlx-lm" || recipe.engine === "mlx-serve" || recipe.engine === "vllm-metal")) await validateMlxServeModel(chosen, await dependencies.modelLibraryRoots?.() ?? []);
        else if (recipe.engine === "mtplx") await validateMtplxModel(chosen, await dependencies.modelLibraryRoots?.() ?? []);
        else if (recipe.engine === "rapid-mlx") await validateRapidModel(chosen, await dependencies.modelLibraryRoots?.() ?? []);
        else if (!chosen.startsWith("/") || !chosen.toLowerCase().endsWith(".gguf")) throw new Error("Choose a .gguf model file.");
        const info = await stat(chosen).catch(() => null);
        if (recipe.engine !== "rapid-mlx" && recipe.engine !== "mtplx" && recipe.engine !== "mlx-serve" && recipe.engine !== "vllm-metal" && recipe.engine !== "sglang" && recipe.engine !== "mlx-lm" && !info?.isFile()) throw new Error("That model file could not be read.");
        await loadRecord(recipe.engine);
        if (!state.record) throw new Error(`Install ${recipe.name} first.`);
        await store.write({ ...state.record, modelPath: chosen, updatedAt: new Date().toISOString() });
        await loadRecord(recipe.engine);
        emit();
        return snapshot();
      });
    },

    async startEngine(raw) {
      const recipe = recipeFor(raw);
      return serialize(async () => {
        const compatibility = managedEngineCompatibility(recipe, process.platform, process.arch, release());
        if (compatibility.state === "unsupported") throw new Error(compatibility.reason);
        if (disposed) throw new Error("Orvlet is quitting; the engine was not started.");
        const state = stateOf(recipe.engine);
        if (state.enrolledLaunch) throw new Error("A memory-lease launch is starting or running. Stop it and wait for exit first.");
        if (state.operation) throw new Error(`${recipe.name} is being changed; wait for it to finish.`);
        await loadRecord(recipe.engine);
        if (state.record?.removalPending) throw new Error("Finish the incomplete removal before starting this engine.");
        const current = state.record?.current;
        if (!current) throw new Error(`Install ${recipe.name} first.`);
        if (state.server && (state.serverState === "running" || state.serverState === "starting")) {
          throw new Error(`Orvlet's ${recipe.name} is already running.`);
        }
        if (recipe.needsModel && !state.record?.modelPath) throw new Error((recipe.engine === "rapid-mlx" || recipe.engine === "mtplx" || (recipe.engine === "mlx-lm" || recipe.engine === "mlx-serve" || recipe.engine === "vllm-metal" || recipe.engine === "sglang" || recipe.engine === "comfyui")) ? "Choose an installed local library model folder first." : "Choose a GGUF model file first.");
        await recoverRecordedOllamaBuilds(store, recipe, state.record!);
        await validateRemovalBuild(store, recipe, state.record!, current);
        if (recipe.engine === "lmstudio-llmster") {
          await validateMistralModel(state.record!.modelPath!, await dependencies.modelLibraryRoots?.() ?? []);
          await prepareLlmsterModel(current, state.record!.modelPath!);
        } else if (recipe.engine === "mistralrs") {
          await validateMistralModel(state.record!.modelPath!, await dependencies.modelLibraryRoots?.() ?? []);
          await ensureMistralRuntime(store.engineDirectory(recipe.engine));
        } else if ((recipe.engine === "mlx-lm" || recipe.engine === "mlx-serve" || recipe.engine === "vllm-metal" || recipe.engine === "sglang")) {
          if (recipe.engine === "sglang") await validateSglangModel(state.record!.modelPath!, await dependencies.modelLibraryRoots?.() ?? []);
          else await validateMlxServeModel(state.record!.modelPath!, await dependencies.modelLibraryRoots?.() ?? []);
          await ensureMlxServeRuntime(store.engineDirectory(recipe.engine));
        } else if (recipe.engine === "mtplx") {
          await validateMtplxModel(state.record!.modelPath!, await dependencies.modelLibraryRoots?.() ?? []);
          await ensureMtplxRuntime(store.engineDirectory(recipe.engine));
        } else if (recipe.engine === "rapid-mlx") {
          await validateRapidModel(state.record!.modelPath!, await dependencies.modelLibraryRoots?.() ?? []);
          await ensureRapidRuntime(store.engineDirectory(recipe.engine));
        } else if (recipe.engine === "omlx") await ensureOmlxRuntime(store);
        else if (recipe.engine === "ollama") await ensureOllamaDataDirectories(store);
        const port = portFor(recipe);
        const answers = dependencies.portAnswers ?? defaultPortAnswers;
        if (await answers(MANAGED_ENGINE_HOST, port)) {
          const message = recipe.engine === "omlx"
            ? `Port ${port} could not be confirmed free. Another program or a local networking restriction may be responsible. Orvlet did not start its build or stop another program.`
            : `Another program is already using port ${port} on this Mac (perhaps your own ${recipe.name}). Orvlet did not start its build and did not stop that program.`;
          fail(state, message);
          state.serverState = "failed";
          emit();
          throw new Error(message);
        }
        // Row 2457: start llama.cpp with the context this Mac can hold, not the checkpoint's whole
        // window, and refuse a model that cannot fit at all instead of starting and failing.
        const modelPath = state.record?.modelPath;
        const contextFit =
          recipe.buildKind === "cmake-llama-server" && modelPath
            ? fittedManagedContext({
                totalMemoryBytes: totalmem(),
                modelBytes: (await stat(modelPath).catch(() => null))?.size,
                geometry: await readGgufGeometry(modelPath).catch(() => undefined),
              })
            : {};
        if (contextFit.refusal) throw new Error(contextFit.refusal);
        state.projectorPath =
          recipe.buildKind === "cmake-llama-server" && modelPath
            ? await findGgufProjector(modelPath).catch(() => undefined)
            : undefined;
        const argv = managedEngineStartCommand(recipe, state, port, contextFit.contextTokens, state.projectorPath);
        if (!argv) throw new Error(`Orvlet cannot start this ${recipe.name} build.`);
        if (current.executablePath !== managedEngineExecutable(recipe, current.installPath)) throw new Error("The install record names an unexpected executable.");
        if (recipe.engine === "vllm-metal") await prepareVllmLogging(store.engineDirectory(recipe.engine));
        const sglangRuntime = recipe.engine === "sglang" ? await prepareSglangRuntime(store.engineDirectory(recipe.engine)) : undefined;
        const vllmIpc = recipe.engine === "vllm-metal" ? await createVllmIpc(store.engineDirectory(recipe.engine)) : undefined;
        delete state.health;
        const { server, tail } = spawnManagedEngineServer({
          ...(vllmIpc ? { vllmIpc } : {}),
          ...(sglangRuntime ? { sglangRuntime } : {}),
          recipe,
          state,
          argv,
          cwd: current.installPath,
          baseUrl: baseUrl(recipe),
          revision: current.revision,
          environment: await readEnvironment({ fresh: false }),
          ...(dependencies.spawnProcess ? { spawnProcess: dependencies.spawnProcess } : {}),
          onChange: emit,
          warn: (message) => log.warn(message),
        });
        const owned = server.process;
        emit();
        log.info(`[managed-engines] starting ${recipe.engine} ${current.revision} pid=${owned.pid ?? "unknown"} port=${port}`);
        try {
          if (recipe.engine === "lmstudio-llmster") await waitForLlmsterReady({ build: current, modelPath: modelPath!, port, owned, fetchImpl, timeoutMs: readyTimeoutMs, quitting: () => disposed });
          else await waitForManagedEngineReady({
            recipe,
            origin: baseUrl(recipe),
            ...((recipe.engine === "mtplx" || (recipe.engine === "mlx-lm" || recipe.engine === "mlx-serve" || recipe.engine === "vllm-metal" || recipe.engine === "sglang" || recipe.engine === "comfyui" || recipe.engine === "mistralrs")) ? { expectedModelPath: modelPath } : {}),
            expectedVersion: current.tag.replace(/^v/u, ""),
            ownsListener: () => ownsListener(port, owned.pid),
            owned,
            fetchImpl,
            timeoutMs: readyTimeoutMs,
            pollIntervalMs,
            quitting: () => disposed,
            within,
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          server.stopRequested = true;
          await owned.terminate(stopTimeoutMs);
          state.serverState = disposed ? "stopped" : "failed";
          if (!disposed) fail(state, reason, tail);
          emit();
          throw new Error(reason);
        }
        server.startedAt = new Date().toISOString();
        state.serverState = "running";
        emit();
        return snapshot();
      });
    },

    async stopEngine(raw) {
      const recipe = recipeFor(raw);
      return serialize(async () => {
        const state = stateOf(recipe.engine);
        if (state.server) await stopServer(state);
        else if (state.serverState !== "stopped") {
          state.serverState = "stopped";
          delete state.message;
          emit();
        }
        return snapshot();
      });
    },

    ...createManagedEngineOpeners({ recipeFor, stateOf, baseUrl, dependencies, log }),

    setActive(raw) {
      return serialize(async () => {
        if (disposed) throw new Error("Orvlet is quitting; active engine was not changed.");
        const parsed = managedEngineSetActiveRequestSchema.safeParse(raw);
        if (!parsed.success) throw new Error("Choose Orvlet Engine or a known managed engine.");
        await loadActiveEngine();
        if (activeEngineError) throw new Error(activeEngineError);
        const target = parsed.data.engine;
        if (target !== "orvlet-engine") {
          const recipe = managedEngineRecipe(target);
          await loadRecord(recipe.engine);
          const state = stateOf(recipe.engine);
          if (state.damaged) throw new Error(`${recipe.name}'s install record is damaged; repair it before activating.`);
          if (state.record?.removalPending) throw new Error(`Finish removing ${recipe.name} before activating it.`);
          if (!state.record?.current) throw new Error(`Install ${recipe.name} before setting it as the active engine.`);
          await validateRemovalBuild(store, recipe, state.record, state.record.current);
          if (await recordedOllamaFinalizationPending(store, state.record)) throw new Error("Finish installation finalization before selecting this engine.");
        }
        activeEngine = await writeActiveManagedEngine(store.root, target);
        emit();
        return snapshot();
      });
    },

    async inspectHealth(raw) {
      const recipe = recipeFor(raw);
      return serialize(async () => {
        if (disposed) throw new Error("Orvlet is quitting; health inspection did not run.");
        const state = stateOf(recipe.engine);
        if (!state.operation) await loadRecord(recipe.engine);
        const health = await inspectManagedEngineHealth({
          recipe,
          state,
          store,
          port: portFor(recipe),
          fetchImpl,
          ownsListener: (pid) => ownsListener(portFor(recipe), pid),
        });
        state.health = health;
        emit();
        return health;
      });
    },

    async dispose() {
      externalAbort.abort();externalPreviews.clear();
      disposed = true;
      metadataAbort.abort();
      updateGeneration++;
      checking=false;
      for (const state of engines.values()) {
        state.abort?.abort();
        if (state.server) {
          state.server.stopRequested = true;
          const server = state.server;
          await server.process.terminate(stopTimeoutMs);
          if (server.process.exit) await server.settled;
        }
      }
      await queue;
    },
  };
}
