import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  WorkerPoolContext,
  useWorkerPool,
  type WorkerInitializationRenderOptions,
} from "@pierre/diffs/react";
import { WorkerPoolManager } from "@pierre/diffs/worker";
import { createDiffsWorkerHighlighterOptions } from "@/lib/diffsHighlighterEngine.js";
import { ORVLET_DIFFS_DARK_THEME, ORVLET_DIFFS_LIGHT_THEME } from "@/lib/orvletShikiTheme.js";
import { ensureOrvletDiffsThemesRegistered, useActiveCodeThemeState } from "@/lib/useActiveCodeTheme.js";
import { logger } from "@/logger.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/store/index.js";
import { useOrvletStore } from "@/store/StoreProvider.js";

function createDiffsWorker(): Worker {
  return new Worker(new URL("../workers/diffs.worker.ts", import.meta.url), {
    type: "module",
    name: "orvlet-diffs-worker",
  });
}

function resolveWorkerPoolSize(): number {
  if (typeof navigator === "undefined") {
    return 2;
  }

  const hardwareConcurrency = navigator.hardwareConcurrency;
  if (!Number.isFinite(hardwareConcurrency) || hardwareConcurrency <= 0) {
    return 2;
  }

  return Math.max(1, Math.min(4, Math.floor(hardwareConcurrency / 2)));
}

interface DiffsWorkerPoolController {
  ensurePool: () => WorkerPoolManager | undefined;
  notifyActivated: () => void;
}

const DiffsWorkerPoolControllerContext = createContext<DiffsWorkerPoolController | null>(null);

export interface DiffsWorkerPoolProviderProps {
  children: ReactNode;
  /** Optional worker factory override (primarily for tests). */
  workerFactory?: () => Worker;
  /** Optional pool size override (primarily for tests). */
  poolSize?: number;
}

/**
 * Lazily boots this window's shared `@pierre/diffs` Shiki Web Worker pool on the first consumer
 * request (`DiffViewer`, `CodeViewer`, or direct caller). Returns `undefined` when `disabled` is
 * true or when workers are unavailable.
 */
export function useDiffsWorkerPool(
  options: { disabled?: boolean } = {},
): WorkerPoolManager | undefined {
  const disabled = options.disabled === true;
  const controller = useContext(DiffsWorkerPoolControllerContext);
  const outerPool = useWorkerPool();

  const pool = disabled
    ? undefined
    : controller
      ? controller.ensurePool()
      : outerPool;

  useEffect(() => {
    if (disabled || !controller) {
      return;
    }
    controller.ensurePool();
    controller.notifyActivated();
  }, [controller, disabled]);

  return pool;
}

function WorkerRenderOptionsSync({
  highlighterOptions,
  workerPool,
  initialOptions,
}: {
  highlighterOptions: WorkerInitializationRenderOptions;
  workerPool: WorkerPoolManager | undefined;
  initialOptions: WorkerInitializationRenderOptions | undefined;
}) {
  const lastSyncedRef = useRef<{
    pool: WorkerPoolManager | undefined;
    options: WorkerInitializationRenderOptions | undefined;
  }>({
    pool: workerPool,
    options: initialOptions,
  });

  useEffect(() => {
    if (!workerPool) {
      lastSyncedRef.current = { pool: undefined, options: undefined };
      return;
    }
    if (
      lastSyncedRef.current.pool === workerPool &&
      lastSyncedRef.current.options === highlighterOptions
    ) {
      return;
    }
    lastSyncedRef.current = { pool: workerPool, options: highlighterOptions };

    void workerPool
      .setRenderOptions({
        theme: highlighterOptions.theme,
        lineDiffType: highlighterOptions.lineDiffType,
        maxLineDiffLength: highlighterOptions.maxLineDiffLength,
        tokenizeMaxLineLength: highlighterOptions.tokenizeMaxLineLength,
        useTokenTransformer: highlighterOptions.useTokenTransformer,
      })
      .catch((error: unknown) => {
        logger.warn("[DiffsWorkerPoolProvider] Sync rendering parameters fail", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
  }, [highlighterOptions, workerPool]);

  return null;
}

export function DiffsWorkerPoolProvider({
  children,
  workerFactory,
  poolSize: poolSizeOverride,
}: DiffsWorkerPoolProviderProps) {
  const codePreviewSettings = useOrvletStore(
    (state) => state.codePreviewSettings ?? DEFAULT_CODE_PREVIEW_SETTINGS,
  );
  const activeCodeTheme = useActiveCodeThemeState();

  const highlighterOptions = useMemo<WorkerInitializationRenderOptions>(
    () =>
      createDiffsWorkerHighlighterOptions({
        lightTheme: activeCodeTheme.active ? ORVLET_DIFFS_LIGHT_THEME : codePreviewSettings.lightTheme,
        darkTheme: activeCodeTheme.active ? ORVLET_DIFFS_DARK_THEME : codePreviewSettings.darkTheme,
      }),
    [activeCodeTheme.active, codePreviewSettings.darkTheme, codePreviewSettings.lightTheme],
  );

  const poolSize = useMemo(
    () => poolSizeOverride ?? resolveWorkerPoolSize(),
    [poolSizeOverride],
  );
  const resolvedWorkerFactory = workerFactory ?? createDiffsWorker;
  const canUseWorkerPool =
    typeof window !== "undefined" && (workerFactory !== undefined || typeof Worker !== "undefined");

  const [bootedPool, setBootedPool] = useState<WorkerPoolManager | undefined>(undefined);
  const runtimeRef = useRef<{
    pool: WorkerPoolManager | undefined;
    poolInitialOptions: WorkerInitializationRenderOptions | undefined;
    activated: boolean;
    mounted: boolean;
    highlighterOptions: WorkerInitializationRenderOptions;
    poolSize: number;
    workerFactory: () => Worker;
    canUseWorkerPool: boolean;
  }>({
    pool: undefined,
    poolInitialOptions: undefined,
    activated: false,
    mounted: false,
    highlighterOptions,
    poolSize,
    workerFactory: resolvedWorkerFactory,
    canUseWorkerPool,
  });

  runtimeRef.current.highlighterOptions = highlighterOptions;
  runtimeRef.current.poolSize = poolSize;
  runtimeRef.current.workerFactory = resolvedWorkerFactory;
  runtimeRef.current.canUseWorkerPool = canUseWorkerPool;

  const controller = useMemo<DiffsWorkerPoolController>(() => {
    const createPoolInstance = (): WorkerPoolManager | undefined => {
      const runtime = runtimeRef.current;
      if (!runtime.canUseWorkerPool) {
        return undefined;
      }
      if (!runtime.pool) {
        ensureOrvletDiffsThemesRegistered();
        runtime.poolInitialOptions = runtime.highlighterOptions;
        runtime.pool = new WorkerPoolManager(
          {
            workerFactory: runtime.workerFactory,
            poolSize: runtime.poolSize,
          },
          runtime.highlighterOptions,
        );
      }
      return runtime.pool;
    };

    return {
      ensurePool() {
        const runtime = runtimeRef.current;
        if (!runtime.canUseWorkerPool) {
          return undefined;
        }
        runtime.activated = true;
        return createPoolInstance();
      },
      notifyActivated() {
        const runtime = runtimeRef.current;
        if (!runtime.mounted) {
          return;
        }
        const pool = runtime.pool;
        if (pool) {
          setBootedPool((current) => (current === pool ? current : pool));
        }
      },
    };
  }, []);

  useEffect(() => {
    const runtime = runtimeRef.current;
    runtime.mounted = true;
    if (runtime.activated && !runtime.pool && runtime.canUseWorkerPool) {
      const recreated = controller.ensurePool();
      if (recreated) {
        setBootedPool(recreated);
      }
    } else if (runtime.pool) {
      const existing = runtime.pool;
      setBootedPool((current) => (current === existing ? current : existing));
    }

    return () => {
      runtime.mounted = false;
      if (runtime.pool) {
        runtime.pool.terminate();
        runtime.pool = undefined;
        runtime.poolInitialOptions = undefined;
      }
      setBootedPool(undefined);
    };
  }, [controller]);

  if (!canUseWorkerPool) {
    return <>{children}</>;
  }

  return (
    <DiffsWorkerPoolControllerContext.Provider value={controller}>
      <WorkerPoolContext.Provider value={bootedPool}>
        <WorkerRenderOptionsSync
          highlighterOptions={highlighterOptions}
          workerPool={bootedPool}
          initialOptions={runtimeRef.current.poolInitialOptions}
        />
        {children}
      </WorkerPoolContext.Provider>
    </DiffsWorkerPoolControllerContext.Provider>
  );
}
