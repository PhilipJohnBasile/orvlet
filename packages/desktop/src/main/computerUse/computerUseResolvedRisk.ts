import { classifyComputerUseAction, type ComputerUseCommand } from "@orvlet/shared";

/**
 * Whether `command` is high risk for the app Main resolved but was not for the name the agent used
 * (specs/computer-use.md, "Approvals and permission modes"). The agent's approval was decided for
 * that name, so typing or pasting into a terminal reached by another name was never asked for as
 * such. Electron-free.
 */
export function isRiskierForResolvedApp(
  command: Extract<ComputerUseCommand, { app: string }>,
  resolved: { name?: string; bundleId?: string },
): boolean {
  const risk = (app: string) =>
    classifyComputerUseAction(app, command as Parameters<typeof classifyComputerUseAction>[1]);
  if (risk(command.app) !== "normal") return false;
  return [resolved.name, resolved.bundleId].some(
    (app) => typeof app === "string" && app.length > 0 && risk(app) === "high",
  );
}
