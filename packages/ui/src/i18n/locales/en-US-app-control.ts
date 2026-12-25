/** English strings of the app control tool prompts (specs/app-control-tools.md). */
const appControlMessages: Record<string, string> = {
  "permission.action.appControl.drainTaskQueue": "Drain task queue",
  "permission.title.appControl.drainTaskQueue": "Allow Orvlet's agent to drain a task's queue in {project}?",
  "permission.target.appControl.queueMode": "Queue action",
  "permission.action.appControl.moveTask": "Move task to another workspace",
  "permission.title.appControl.moveTask": "Allow Orvlet's agent to move a task out of {project}?",
  "permission.target.appControl.sourceWorkspace": "Source workspace",
  "permission.target.appControl.destinationWorkspace": "Destination workspace",
  "permission.risk.appControl.tasks":
    "Orvlet's agent changes your task list. Worker controls can address only tasks nested directly under this task.",
  "permission.risk.appControl.startTask":
    "The new task starts working on this message on its own, in Ask before changes: it asks you before it changes anything. Follow-ups can target only this task's direct children.",
  "permission.risk.appControl.startWorker":
    "Starts a regular child task with the selected model and assignment. It runs in Ask before changes with its own approvals.",
  "permission.risk.appControl.addProjectFolder":
    "The agent and its commands may then read and change files in this folder like in the project. You can remove it in Settings → Project folders.",
  "permission.risk.appControl.createBranch":
    "Orvlet's agent changes the Git branch of this project. Nothing is committed or pushed.",
  "permission.risk.appControl.cleanWorktrees":
    "Orvlet's agent runs Git in this project. It never deletes a worktree folder or a branch.",
  "permission.risk.appControl.worktreeHandoff":
    "Orvlet's agent runs Git to move work between this project's checkout and a worktree. It stops on conflicts and never resolves them or deletes anything.",
  "permission.risk.appControl.createWorktree":
    "Orvlet's agent runs Git in this project to add a separate checkout on a new branch. Your project folder, its branch and its files are not changed.",
  "permission.risk.appControl.view": "Orvlet's agent changes what this window shows.",
  "permission.risk.appControl.draftFeedbackReport":
    "Opens this task's local Feedback dialog with a redacted draft for you to review. This does not open a browser or submit the report.",
  "permission.risk.appControl.settings":
    "Orvlet's agent changes an Orvlet setting. It can never change permissions, credentials, providers or security settings.",

  "permission.title.appControl.createTask": "Allow Orvlet's agent to open a new task in {project}?",
  "permission.title.appControl.openTask": "Allow Orvlet's agent to open a task?",
  "permission.title.appControl.renameTask": "Allow Orvlet's agent to rename a task in {project}?",
  "permission.title.appControl.tagTask": "Allow Orvlet's agent to change a task's tags in {project}?",
  "permission.title.appControl.pinTask": "Allow Orvlet's agent to pin a task in {project}?",
  "permission.title.appControl.unpinTask": "Allow Orvlet's agent to unpin a task in {project}?",
  "permission.title.appControl.archiveTask": "Allow Orvlet's agent to archive a task in {project}?",
  "permission.title.appControl.restoreTask":
    "Allow Orvlet's agent to restore an archived task in {project}?",
  "permission.title.appControl.changeTask": "Allow Orvlet's agent to change a task in {project}?",
  "permission.title.appControl.showPane": "Allow Orvlet's agent to show a pane?",
  "permission.title.appControl.draftFeedbackReport":
    "Allow Orvlet's agent to open a feedback draft for your review?",
  "permission.title.appControl.openFile": "Allow Orvlet's agent to open a file in the side pane?",
  "permission.title.appControl.openInEditor":
    "Allow Orvlet's agent to open this in your code editor?",
  "permission.target.mcpPreset": "Preset",
  "permission.title.appControl.installMcpPreset": "Allow Orvlet's agent to open your saved MCP preset for you to confirm?",
  "permission.title.appControl.revealPath": "Allow Orvlet's agent to show this in Finder?",
  "permission.title.appControl.cleanWorktrees":
    "Allow Orvlet's agent to prune stale Git worktree records in {project}?",
  "permission.title.appControl.startTask": "Allow Orvlet's agent to start a new task in {project}?",
  "permission.title.appControl.startWorker":
    "Allow Orvlet's agent to start a worker in {project} using {model}?",
  "permission.title.appControl.addProjectFolder":
    "Allow Orvlet's agent to add a folder to {project}?",
  "permission.title.appControl.createBranch":
    "Allow Orvlet's agent to create the branch {branch} in {project}?",
  "permission.title.appControl.createAndSwitchBranch":
    "Allow Orvlet's agent to create and switch to the branch {branch} in {project}?",
  "permission.title.appControl.listWorktrees":
    "Allow Orvlet's agent to check {project} for stale Git worktree records?",
  "permission.title.appControl.worktreeHandoff":
    "Allow Orvlet's agent to move work between {project} and a worktree?",
  "permission.title.appControl.createWorktree":
    "Allow Orvlet's agent to create a Git worktree of {project}?",
  "permission.title.appControl.setLayout": "Allow Orvlet's agent to change the window layout?",
  "permission.title.appControl.changeSettingUnknown": "Allow Orvlet's agent to change a setting?",
  "permission.title.appControl.read": "Allow Orvlet's agent to read Orvlet's tasks or settings?",

  "permission.appControl.pane.diff.title": "Allow Orvlet's agent to show the diff pane?",
  "permission.appControl.pane.terminal.title": "Allow Orvlet's agent to open a terminal tab?",
  "permission.appControl.pane.browser.title": "Allow Orvlet's agent to show the built-in browser?",
  "permission.appControl.pane.plan.title": "Allow Orvlet's agent to show the task's plan?",
  "permission.appControl.pane.files.title": "Allow Orvlet's agent to show the project's files?",

  "permission.appControl.setting.theme.title":
    "Allow Orvlet's agent to change the theme to {value}?",
  "permission.appControl.setting.fontSize.title":
    "Allow Orvlet's agent to change the font size to {value}?",
  "permission.appControl.setting.taskNotifications.title":
    "Allow Orvlet's agent to set task notifications to {value}?",
  "permission.appControl.setting.notificationSound.title":
    "Allow Orvlet's agent to set the notification sound to {value}?",
  "permission.appControl.setting.sidebarSort.title":
    "Allow Orvlet's agent to sort the sidebar by {value}?",

  "permission.action.appControl.createTask": "Open a new task",
  "permission.action.appControl.openTask": "Open a task",
  "permission.action.appControl.renameTask": "Rename a task",
  "permission.action.appControl.tagTask": "Change a task's tags",
  "permission.action.appControl.pinTask": "Pin a task",
  "permission.action.appControl.unpinTask": "Unpin a task",
  "permission.action.appControl.archiveTask": "Archive a task",
  "permission.action.appControl.restoreTask": "Restore an archived task",
  "permission.action.appControl.changeTask": "Change a task",
  "permission.action.appControl.showPane": "Show a pane",
  "permission.action.appControl.draftFeedbackReport": "Review a local feedback draft",
  "permission.action.appControl.openFile": "Open a file",
  "permission.action.appControl.openInEditor": "Open in code editor",
  "permission.action.appControl.installMcpPreset": "Add saved MCP preset",
  "permission.action.appControl.revealPath": "Show in Finder",
  "permission.action.appControl.cleanWorktrees": "Prune stale worktree records",
  "permission.action.appControl.listWorktrees": "Check for stale worktree records",
  "permission.action.appControl.createWorktree": "Create a worktree",
  "permission.action.appControl.worktreeHandoff": "Hand off work to or from a worktree",
  "permission.action.appControl.startReviewGuides": "Write review guides",
  "permission.risk.appControl.startReviewGuides":
    "Each pull request's diff and open conversations are sent to this project's model to write the guide. Guides are stored on this Mac; nothing is posted to GitHub.",
  "permission.title.appControl.startReviewGuides": "Allow Orvlet's agent to write review guides in {project}?",
  "permission.target.appControl.pullRequests": "Pull requests",
  "permission.action.appControl.startTask": "Start a new task",
  "permission.action.appControl.startTrainingJob": "Start a training job",
  "permission.title.appControl.startTrainingJob": "Allow Orvlet's agent to start this job in {project}?",
  "permission.risk.appControl.startTrainingJob":
    "The job runs on this Mac and uses its memory and time. It was planned by Orvlet, not by the agent: the cost below is Orvlet's estimate. You can stop it in Settings → Model library → Train.",
  "permission.target.appControl.trainingPlan": "Job",
  "permission.target.appControl.trainingCost": "Expected cost",
  "permission.target.appControl.trainingSuccess": "Success criteria",
  "permission.target.appControl.trainingWarnings": "Warnings",
  "permission.action.appControl.startWorker": "Start a worker task",
  "permission.action.appControl.addProjectFolder": "Add a folder to this project",
  "permission.action.appControl.createBranch": "Create a branch",
  "permission.action.appControl.createAndSwitchBranch": "Create and switch to a branch",
  "permission.target.appControl.reason": "Reason",
  "permission.target.appControl.feedbackTitle": "Draft title",
  "permission.target.appControl.branch": "Branch",
  "permission.target.appControl.name": "Name",
  "permission.target.appControl.startingPoint": "Starting point",
  "permission.target.appControl.direction": "Direction",
  "permission.target.appControl.mode": "Apply as",
  "permission.target.appControl.firstMessage": "First message",
  "permission.target.appControl.workerModel": "Provider and model",
  "permission.target.appControl.workerReasoning": "Reasoning",
  "permission.target.appControl.workerWorkflow": "Required review stages",
  "permission.target.appControl.workerGate": "Gate and result",
  "permission.target.appControl.runsIn": "Runs in",
  "permission.appControl.showMessage": "Show the full message",
  "permission.appControl.hideMessage": "Hide the full message",
  "permission.action.appControl.setLayout": "Change the window layout",
  "permission.action.appControl.changeSetting": "Change a setting",
  "permission.action.appControl.read": "Read Orvlet's tasks or settings",

  "permission.target.task": "Task",
  "permission.target.taskTitle": "Title",
  "permission.target.taskTags": "Tags",
  "permission.target.change": "Change",
  "permission.target.setting": "Setting",
  "permission.option.allowAppControlTasksInProject":
    "Always allow the agent to change tasks in this project",
  "permission.option.allowAppControlViewInProject":
    "Always allow the agent to change this window's view in this project",
};

export default appControlMessages;
