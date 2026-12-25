// OSC 7501 in a terminal pane (specs/program-status-osc7501.md). The pane consumes every program
// status sequence so none is drawn, and answers the support query as terminal-generated input. The
// reports themselves are read by the window's Local Host status pipeline, not here.
import type { IDisposable, IParser } from "@xterm/xterm";
import { PROGRAM_STATUS_OSC, PROGRAM_STATUS_SUPPORT_REPLY, isProgramStatusSupportReply } from "@orvlet/shared/program-status";

export function registerTerminalProgramStatusHandler(
  parser: IParser,
  reply: (data: string) => void,
): IDisposable {
  return parser.registerOscHandler(PROGRAM_STATUS_OSC, (data) => {
    if (isProgramStatusSupportReply(data)) reply(PROGRAM_STATUS_SUPPORT_REPLY);
    return true;
  });
}
