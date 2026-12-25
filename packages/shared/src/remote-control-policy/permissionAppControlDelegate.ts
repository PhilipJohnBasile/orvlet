// The approval of app_delegate_task (row 3027, specs/peer-environments.md): which machine, and the exact message it will run.
import type { PermissionPresentation } from "./permissionPresentationTypes.js";
import { message, read, target } from "./permissionAppControlHelpers.js";

export function describeDelegateTask(
  base: { category: "appControl"; risk: PermissionPresentation["risk"] },
  input: Record<string, unknown> | null,
): PermissionPresentation {
  const content = read(input, "prompt") ?? "";
  const environment = read(input, "environment") ?? "";
  return {
    ...base,
    action: message("Run a task on another machine"),
    title: message("Allow Orvlet's agent to start a task on another machine?"),
    risk: message("The other machine runs this exact message as an ordinary thread in its project; this task is woken with the result. Every call requires your approval."),
    highRisk: true,
    targets: [target("text", "Machine", environment), target("text", "Message", content)],
    ...(content.length > 300 ? { code: content, codeToggle: { show: "permission.appControl.showMessage", hide: "permission.appControl.hideMessage" } } : {}),
  };
}
