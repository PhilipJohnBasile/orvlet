/**
 * Bounded, sanitized main-world component context extractor for the embedded browser guest
 * preload (specs/browser-use.md, row 3292). Runs inside the page's JavaScript world via
 * `contextBridge.executeInMainWorld` so React fiber metadata can be read without exposing
 * host/preload internals or returning live DOM/fiber references back to the caller.
 */

export const PAGE_WORLD_ELEMENT_CONTEXT_KEY = "__orvletReadPageElementContext__";

export interface PageWorldElementContext {
  componentName?: string;
  filePath?: string;
  line?: number;
  column?: number;
  framework?: string;
}

const MAX_FIBER_DEPTH = 24;
const MAX_STRING_LEN = 240;

function trimText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/[\r\n\t]+/gu, " ").trim();
  if (!trimmed) return undefined;
  return trimmed.length > MAX_STRING_LEN ? trimmed.slice(0, MAX_STRING_LEN) : trimmed;
}

function finiteLine(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Extracts bounded primitive component context from a DOM element (crossing open shadow hosts
 * for `data-orvlet-component` and inspecting React 16–19 `__reactFiber$`/`__reactInternalInstance$`
 * keys when present). Never returns DOM nodes, functions, or fiber objects.
 */
export function extractBoundedPageElementContext(element: unknown): PageWorldElementContext | null {
  if (!element || typeof element !== "object") return null;
  try {
    let cursor: unknown = element;
    for (let steps = 0; cursor && typeof cursor === "object" && steps < 16; steps += 1) {
      const candidate = cursor as {
        getAttribute?: (name: string) => string | null;
        parentElement?: unknown;
        getRootNode?: () => { nodeType?: number; host?: unknown } | null;
      };
      const attr =
        typeof candidate.getAttribute === "function"
          ? trimText(candidate.getAttribute("data-orvlet-component"))
          : undefined;
      if (attr) {
        try {
          const parsed = JSON.parse(attr) as Record<string, unknown>;
          if (parsed && typeof parsed === "object") {
            const componentName = trimText(parsed.name ?? parsed.componentName);
            const filePath = trimText(parsed.filePath ?? parsed.fileName);
            const line = finiteLine(parsed.line ?? parsed.lineNumber);
            const column = finiteLine(parsed.column ?? parsed.columnNumber);
            const framework = trimText(parsed.framework);
            if (componentName || filePath) {
              return {
                ...(componentName ? { componentName } : {}),
                ...(filePath ? { filePath } : {}),
                ...(line !== undefined ? { line } : {}),
                ...(column !== undefined ? { column } : {}),
                ...(framework ? { framework } : {}),
              };
            }
          }
        } catch {
          return { componentName: attr };
        }
      }
      if (candidate.parentElement) {
        cursor = candidate.parentElement;
      } else {
        const root = typeof candidate.getRootNode === "function" ? candidate.getRootNode() : null;
        cursor = root && root.nodeType === 11 ? root.host : null;
      }
    }

    const ownKeys = Object.keys(element as Record<string, unknown>);
    const fiberKey = ownKeys.find(
      (key) => key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$"),
    );
    if (!fiberKey) return null;
    let fiber = (element as Record<string, unknown>)[fiberKey] as
      | {
          type?: unknown;
          _debugSource?: { fileName?: unknown; lineNumber?: unknown; columnNumber?: unknown };
          return?: unknown;
        }
      | null
      | undefined;
    for (let depth = 0; fiber && typeof fiber === "object" && depth < MAX_FIBER_DEPTH; depth += 1) {
      const fiberType = fiber.type as
        | { displayName?: unknown; name?: unknown; render?: { displayName?: unknown; name?: unknown } }
        | string
        | null
        | undefined;
      let componentName: string | undefined;
      if (typeof fiberType === "function" || (fiberType && typeof fiberType === "object")) {
        componentName =
          trimText(fiberType.displayName) ??
          trimText(fiberType.name) ??
          trimText(fiberType.render?.displayName) ??
          trimText(fiberType.render?.name);
      }
      const debugSource = fiber._debugSource;
      const filePath = trimText(debugSource?.fileName);
      const line = finiteLine(debugSource?.lineNumber);
      const column = finiteLine(debugSource?.columnNumber);
      if (componentName || filePath) {
        return {
          ...(componentName ? { componentName } : {}),
          ...(filePath ? { filePath } : {}),
          ...(line !== undefined ? { line } : {}),
          ...(column !== undefined ? { column } : {}),
          framework: "react",
        };
      }
      fiber = fiber.return as typeof fiber;
    }
    return null;
  } catch {
    return null;
  }
}

export function sanitizePageWorldElementContext(raw: unknown): PageWorldElementContext | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const componentName = trimText(record.componentName);
  const filePath = trimText(record.filePath);
  const line = finiteLine(record.line);
  const column = finiteLine(record.column);
  const framework = trimText(record.framework);
  if (!componentName && !filePath) return null;
  return {
    ...(componentName ? { componentName } : {}),
    ...(filePath ? { filePath } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
    ...(framework ? { framework } : {}),
  };
}
