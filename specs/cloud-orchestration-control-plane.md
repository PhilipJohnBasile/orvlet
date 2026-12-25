# Cloud-Connected Orchestration Control Plane ("Oz")

> **Status: retired; superseded by [cloud-runner-sessions.md](cloud-runner-sessions.md).** This was
> a plan for a vendor-style control plane of cloud task runners. It was never implemented: a
> work-in-progress simulation (an in-memory task list with a "local simulation sandbox") was removed
> on 2026-09-29 because it returned invented results, and the files, service, dialog and test this
> document used to name (`cloudTasksBridge.ts`, `cloudTasksBridgeService.ts`, a cloud tasks dialog,
> `tests/cloud-tasks-bridge.test.ts`) do not exist.

The standalone counterpart is **runner tasks** on machines the user owns, reached over the user's
own SSH: `orvlet env run|tasks|task|fetch|diff|apply` and the desktop's **Runner tasks** dialog
submit a task, list it with its status, show the runner's changes and apply them to the local files
([cloud-runner-sessions.md](cloud-runner-sessions.md), "Starting a runner task" through "Desktop:
Runner tasks"). Runner profiles are [cloud-runner-environments-row944-v153.md](cloud-runner-environments-row944-v153.md);
moving an interactive task is "Desktop: Move to runner" in the same document. There is no hosted
service, account, relay or vendor compute, and no separate orchestration audit log: each runner task
keeps its own local record and its runner folder.
