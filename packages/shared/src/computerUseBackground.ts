/** Validates explicit AX-only background input before it crosses any process boundary. */
export function computerUseBackgroundIssue(command: {
  method: string; background?: boolean; elementIndex?: number; x?: number; y?: number;
  button?: string; clickCount?: number; modifiers?: readonly string[]; key?: string;
}): { path: string; message: string } | undefined {
  if (command.method === "click" && command.background === true &&
      (command.elementIndex === undefined || command.x !== undefined || command.y !== undefined ||
       (command.button ?? "left") !== "left" || (command.clickCount ?? 1) !== 1 ||
       (command.modifiers?.length ?? 0) > 0)) {
    return { path: "background", message: "Background clicks require one indexed left click without coordinates." };
  }
  if (command.method === "typeText" &&
      (command.background === true ? command.elementIndex === undefined : command.elementIndex !== undefined)) {
    return { path: "elementIndex", message: "An explicit element index and background: true are required together for background text insertion." };
  }
  if (command.method === "pressKey" && command.background === true && typeof command.key === "string" &&
      /(?:^|\+) *(?:cmd|command|meta|super|⌘)/iu.test(command.key)) {
    return { path: "background", message: "Background key input cannot hold Command; use the foreground form for shortcuts." };
  }
  return undefined;
}
