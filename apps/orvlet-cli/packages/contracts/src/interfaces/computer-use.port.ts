import type { ModelInputMessage } from "../model/message-content.js";
import type { JsonSchema } from "../model/protocol-identity.js";
import type { TraceContext } from "../tracing/tracer.js";

/**
 * ComputerUsePort — the agent side of Computer Use (specs/computer-use.md).
 *
 * The implementation (ProtocolComputerUseBroker) sends each command as an Orvlet Protocol
 * `interaction/computerUseExecute` request to the Host, which forwards it to Electron Main and its
 * native helper. The command and result types structurally mirror `computerUseCommandSchema` and
 * `computerUseExecuteResultSchema` in @orvlet/shared. The existing Host protocol owner validates
 * both directions; this structural port does not import its runtime schemas.
 */

export type ComputerUseMouseButton = "left" | "right" | "middle";
export type ComputerUseClickModifierName = "cmd" | "shift" | "option" | "ctrl";
export type ComputerUsePerformableActionName =
  | "press"
  | "show_menu"
  | "increment"
  | "decrement"
  | "confirm"
  | "cancel"
  | "pick"
  | "raise"
  | "scroll_to_visible"
  | "open";
export type ComputerUseScrollDirection = "up" | "down" | "left" | "right";

export type ComputerUsePortCommand =
  | { method: "listApps" }
  | { method: "openApp"; app: string }
  | { method: "getAppState"; app: string; screenshot?: boolean; maxElements?: number }
  | { method: "screenshot"; app: string }
  | {
      method: "click";
      app: string;
      background?: boolean;
      elementIndex?: number;
      x?: number;
      y?: number;
      button?: ComputerUseMouseButton;
      clickCount?: number;
      modifiers?: ComputerUseClickModifierName[];
    }
  | { method: "typeText"; app: string; text: string; background?: boolean; elementIndex?: number }
  | { method: "pressKey"; app: string; key: string; repeatCount?: number }
  | {
      method: "scroll";
      app: string;
      direction: ComputerUseScrollDirection;
      amount?: number;
      elementIndex?: number;
      x?: number;
      y?: number;
      modifiers?: ComputerUseClickModifierName[];
    }
  | { method: "drag"; app: string; fromX: number; fromY: number; toX: number; toY: number }
  | { method: "listDisplays" }
  | { method: "moveWindowToDisplay"; app: string; displayId: number }
  | { method: "setFullScreen"; app: string; fullScreen: boolean }
  | { method: "highlight"; app: string; elementIndex?: number; x?: number; y?: number; width?: number; height?: number; text: string; seconds?: number; clear?: boolean }
  | { method: "listMenuItems"; app: string; path?: string[] }
  | { method: "selectMenuItem"; app: string; path: string[] }
  | { method: "zoom"; app: string; x: number; y: number; width: number; height: number }
  | { method: "batch"; app: string; actions: ComputerUseBatchPortAction[] }
  | { method: "readClipboard"; maxChars?: number }
  | { method: "writeClipboard"; text: string }
  | { method: "findElements"; app: string; query?: string; role?: string; maxResults?: number }
  | { method: "findText"; app: string; query?: string; maxResults?: number }
  | { method: "moveMouse"; app: string; elementIndex?: number; x?: number; y?: number }
  | { method: "performAction"; app: string; elementIndex: number; action: ComputerUsePerformableActionName }
  | { method: "readText"; app: string; maxLines?: number }
  | { method: "selectOption"; app: string; elementIndex: number; option: string }
  | { method: "setValue"; app: string; elementIndex: number; value: string };

/** One action of a batch (mirrors `computerUseBatchActionSchema` in @orvlet/shared). */
export type ComputerUseBatchPortAction =
  | {
      method: "click";
      elementIndex?: number;
      x?: number;
      y?: number;
      button?: ComputerUseMouseButton;
      clickCount?: number;
      modifiers?: ComputerUseClickModifierName[];
    }
  | { method: "typeText"; text: string }
  | { method: "pressKey"; key: string }
  | {
      method: "scroll";
      direction: ComputerUseScrollDirection;
      amount?: number;
      elementIndex?: number;
      x?: number;
      y?: number;
    }
  | { method: "drag"; fromX: number; fromY: number; toX: number; toY: number }
  | { method: "selectMenuItem"; path: string[] }
  | { method: "wait"; seconds: number };

export type ComputerUsePortResult =
  | { ok: true; result: unknown; allowedApps?: string[]; readOnlyApps?: string[]; deniedApps?: string[] }
  | { ok: false; error: { code: string; message: string }; allowedApps?: string[]; readOnlyApps?: string[]; deniedApps?: string[] };

export interface ComputerUsePort {
  execute(input: {
    sessionId: string;
    turnId?: string;
    toolCallId?: string;
    command: ComputerUsePortCommand;
    traceContext?: TraceContext;
    signal?: AbortSignal;
  }): Promise<ComputerUsePortResult>;
}

/** A configured local vision model that `computer_use_ground_target` can route to. */
export interface ComputerUseGroundingModel {
  providerId: string;
  modelId: string;
}

/**
 * Optional route for screenshot grounding when the task's own model is not a local vision model
 * (specs/computer-use-local-grounding-v153-row-1413.md). The runtime owns model selection from its
 * live catalog: only enabled image-capable models on this Mac are eligible, never a cloud fallback.
 * One request, no tools, no history. The port holds no screenshot or coordinate state.
 */
export interface ComputerUseGroundingModelPort {
  /** The local vision model a grounding request would use now, or undefined when none qualifies. */
  select(): ComputerUseGroundingModel | undefined;
  generate(input: {
    model: ComputerUseGroundingModel;
    messages: ModelInputMessage[];
    responseJsonSchema: JsonSchema;
    maxOutputTokens: number;
    /** 0: grounding asks for greedy decoding so one screenshot gives one repeatable answer. */
    temperature: number;
    abortSignal: AbortSignal;
  }): Promise<{ text: string; finishReason: string }>;
}
