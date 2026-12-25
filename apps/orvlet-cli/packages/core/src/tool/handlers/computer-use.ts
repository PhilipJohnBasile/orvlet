import type { ToolEntry } from "../types.js";
import type { ComputerUseToolPolicy } from "./computer-use-entry.js";
import { createComputerUseObservationEntries } from "./computer-use-observation-entries.js";
import { createComputerUseInputEntries } from "./computer-use-input-entries.js";
import { createComputerUseWindowEntries } from "./computer-use-window-entries.js";
import { createComputerUseBatchClipboardEntries } from "./computer-use-batch-clipboard-entries.js";
import { createComputerUseElementEntries } from "./computer-use-element-entries.js";

export function createComputerUseToolEntries(policy: ComputerUseToolPolicy): ToolEntry[] {
  const { listApps, openApp, getAppState, groundTarget, screenshot } = createComputerUseObservationEntries(policy);
  const { click, typeText, pressKey, scroll, drag, wait } = createComputerUseInputEntries(policy);
  const { listDisplays, moveToDisplay, setFullScreen, highlight, listMenuItems, selectMenuItem, zoom } = createComputerUseWindowEntries(policy);
  const { batch, clipboardRead, clipboardWrite } = createComputerUseBatchClipboardEntries(policy);
  const { findElements, findText, hover, performAction, setValue, readText, selectOption } = createComputerUseElementEntries(policy);

  return [
    listApps,
    openApp,
    getAppState,
    findElements,
    findText,
    readText,
    screenshot,
    groundTarget,
    click,
    hover,
    performAction,
    setValue,
    selectOption,
    typeText,
    pressKey,
    scroll,
    drag,
    wait,
    listDisplays,
    moveToDisplay,
    setFullScreen,
    highlight,
    listMenuItems,
    selectMenuItem,
    zoom,
    batch,
    clipboardRead,
    clipboardWrite,
  ];
}

export type { ComputerUseToolPolicy } from "./computer-use-entry.js";
export { formatAppList } from "./computer-use-format.js";
export { formatElement } from "./computer-use-format.js";
export { formatAppState } from "./computer-use-format.js";
export { formatDisplayList } from "./computer-use-format.js";
export { formatMenuItems } from "./computer-use-format.js";
export { formatClipboardRead } from "./computer-use-format.js";
export { toBatchPortAction } from "./computer-use-format.js";
export { formatBatchResult } from "./computer-use-format.js";
export { resolveComputerUseRulePolicy } from "./computer-use-entry.js";
