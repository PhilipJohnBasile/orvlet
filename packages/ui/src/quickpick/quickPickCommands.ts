/* eslint-disable max-lines -- Wave 8 integration: the command palette's single command list; wave 8 added several commands at once. */
import { SIMULATOR_COMMANDS, type SimulatorCommand } from "@/lib/simulatorCommandBridge.js";
import { SIDE_PANE_COMMANDS, type SidePaneCommand } from "@/lib/sidePaneCommandBridge.js";
export type QuickPickCommandIcon =
  | "agents"
  | "device"
  | "splitPane"
  | "bell"
  | "book"
  | "browser"
  | "diff"
  | "download"
  | "feedback"
  | "folder"
  | "gitClone"
  | "hash"
  | "link"
  | "message"
  | "mcp"
  | "settings"
  | "sidebarClose"
  | "sidebarOpen"
  | "skills"
  | "themeDark"
  | "themeDim"
  | "themeLight"
  | "terminal"
  | "triage";

export type QuickPickCommandSectionId =
  | "suggested"
  | "chat"
  | "navigation"
  | "panels"
  | "configure"
  | "app";

export const QUICK_PICK_SECTION_ORDER: QuickPickCommandSectionId[] = [
  "suggested",
  "chat",
  "navigation",
  "panels",
  "configure",
  "app",
];

export interface QuickPickCommand {
  id: string;
  sectionId: QuickPickCommandSectionId;
  titleId: string;
  icon: QuickPickCommandIcon;
  shortcut?: string;
  keywords: string[];
  disabled?: boolean;
  run: () => void | Promise<void>;
}

/** Git workbench views the palette opens directly, in palette order. */
export type GitPaletteViewKind = "history" | "stashes" | "undo" | "reflog" | "pull-requests" | "branch-stacks";

export const GIT_PALETTE_COMMANDS: ReadonlyArray<{ id: string; kind: GitPaletteViewKind; titleId: string; keywords: string[] }> = [
  { id: "git-open-history", kind: "history", titleId: "quickPick.command.gitHistory", keywords: ["git", "history", "log", "graph", "commits"] },
  { id: "git-open-stashes", kind: "stashes", titleId: "quickPick.command.gitStashes", keywords: ["git", "stash", "stashes", "shelve", "save changes"] },
  // Opens the undo journal; the user picks and confirms the undo inside the pane.
  { id: "git-open-undo", kind: "undo", titleId: "quickPick.command.gitUndo", keywords: ["git", "undo", "revert", "operation", "backup", "journal"] },
  { id: "git-open-reflog", kind: "reflog", titleId: "quickPick.command.gitRecoverCommits", keywords: ["git", "reflog", "recover", "lost", "commits", "restore"] },
  { id: "git-open-pull-requests", kind: "pull-requests", titleId: "quickPick.command.gitPullRequests", keywords: ["git", "pull request", "pr", "github", "review"] },
  { id: "git-open-branch-stacks", kind: "branch-stacks", titleId: "quickPick.command.gitBranchStacks", keywords: ["git", "branch", "stack", "stacked", "restack"] },
];

interface QuickPickCommandHandlers {
  createTask: () => void;
  /** Feature lessons dialog and the presentation-mode switch (specs/app-ui-refresh-2026-10.md §1, §7). */
  openFeatureLessons?: (() => void) | null;
  togglePresentationMode?: (() => void) | null;
  /** New Temporary Chat (specs/temporary-chat.md). */
  createTemporaryTask?: () => void;
  /** Triage a problem with the user's own agent (specs/problem-triage.md). */
  triageProblem?: (() => void) | null;
  /** Copy as Markdown / Export… of the open task (specs/conversation-export.md); null without one. */
  copyConversationAsMarkdown?: (() => void) | null;
  /** Row 3147: copy the open task's link, its pull request's link or its #number; null without a task. */
  copyTaskLink?: (() => void) | null;
  /** Row 3188: turn the text on the clipboard into an `orvlet://new` draft link for the active project. */
  copyDraftLink?: (() => void) | null;
  copyPullRequestLink?: (() => void) | null;
  copyPullRequestNumber?: (() => void) | null;
  exportConversation?: (() => void) | null;
  /** Deliverables of the open task and the gallery of all tasks (specs/present-deliverables.md). */
  openDeliverables?: (() => void) | null;
  openArtifactsGallery?: (() => void) | null;
  /** Open design canvas: the active task's canvas tab (specs/design-canvas.md, "Opening"); null without a task. */
  openDesignCanvas?: (() => void) | null;
  /** Publish… of the open task (specs/publishing.md). */
  publishConversation?: (() => void) | null;
  /** Runs a side pane action (open a surface, split) in the visible side pane; null while none is shown (specs/clean-pro-ui.md, 4a follow-up). */
  runSidePaneCommand?: ((command: SidePaneCommand) => void) | null;
  /** Runs a simulator toolbar action in the visible Device screen pane; null while no pane shows a simulator (specs/clean-pro-ui.md phase 4b). */
  runSimulatorCommand?: ((command: SimulatorCommand) => void) | null;
  /** Docks the side pane on the other side of the conversation (specs/side-pane-layout.md). */
  switchSidePaneDock?: (() => void) | null;
  /** Shows or hides the side pane, like the header toggle (specs/clean-pro-ui.md, phase 2c). */
  toggleSidePane?: (() => void) | null;
  /** Opens the workspace in the header's selected editor; null without a task (specs/clean-pro-ui.md, phase 2c). */
  openInEditor?: (() => void) | null;
  /** Replay… of the open task and Open replay file… (specs/session-replay.md). */
  replayTask?: (() => void) | null;
  openReplayFile?: (() => void) | null;
  /** Checkpoint tree of the open task (specs/checkpoints.md); null without one. */
  openCheckpoints?: (() => void) | null;
  /** New task from recipe… and Instructions & knowledge… for the active local project (specs/recipes.md). */
  newTaskFromRecipe?: (() => void) | null;
  /** New document from template… (specs/document-template-gallery.md); null without a project. */
  newDocumentFromTemplate?: (() => void) | null;
  /** Compare explicitly selected project files (specs/document-comparison.md). */
  compareDocuments?: (() => void) | null;
  /** Scan document images to a searchable PDF (specs/document-scan-pdf.md). */
  scanDocuments?: (() => void) | null;
  openProjectKnowledge?: (() => void) | null;
  openMeetings?: (() => void) | null;
  /** Join another Mac's shared conversation (specs/collab-group-conversation-row1477.md); desktop. */
  joinSharedConversation?: (() => void) | null;
  /** Share this project with members on the local network (specs/project-share-members-row1478.md). */
  shareProject?: (() => void) | null;
  /** Lessons (specs/lesson-sessions.md), Roles and budgets (specs/role-budget-administration.md), Guardian link (specs/guardian-learner-profiles.md). */
  openLessons?: (() => void) | null;
  openRoleBudget?: (() => void) | null;
  openGuardianLink?: (() => void) | null;
  /** Continuing-education records and provider handoff (specs/continuing-education-records.md). */
  openContinuingEducation?: (() => void) | null;
  openProjectBriefing?: (() => void) | null;
  /** The active local task's evidence graph (specs/evidence-graph.md). */
  openTaskEvidence?: (() => void) | null;
  /** Import task… (specs/task-bundles.md) and Check out pull request… (specs/github.md). */
  importTask?: (() => void) | null;
  checkoutPullRequest?: (() => void) | null;
  /** Guided auto mode setup (specs/approval-reviewer.md, "Guided setup"). */
  autoModeSetup?: (() => void) | null;
  /** Search files on this Mac… (specs/local-file-search.md); desktop only. */
  searchLocalFiles?: (() => void) | null;
  /** Row 3195 (specs/command-palette-actions.md): Open usage, Open appearance settings and Clone project… */
  openUsage?: (() => void) | null;
  openAppearanceSettings?: (() => void) | null;
  cloneProject?: (() => void) | null;
  /** Delete project data… (specs/project-state-purge.md); null without a local project. */
  deleteProjectData?: (() => void) | null;
  /** Git: Create Tag at HEAD (specs/git-tags.md); null without a local repository project. */
  createGitTagAtHead?: (() => void) | null;
  /**
   * Opens the Git workbench at a view (specs/git-cli-open.md, "Palette and Changes pane"); null
   * without a local repository project. Each command only opens its pane; nothing runs from here.
   */
  openGitWorkbenchView?: ((kind: GitPaletteViewKind) => void) | null;
  /** Runner tasks… of the current local project (specs/cloud-runner-sessions.md). */
  openRunnerTasks?: (() => void) | null;
  /** Next task needing attention (specs/keyboard-navigation.md). */
  nextAttentionTask?: () => void;
  /** Agent Manager (specs/agent-manager.md). */
  openAgentManager?: () => void;
  openStudio?: () => void;
  openParityLedger?: () => void;
  openCouncil?: () => void;
  newCouncil?: () => void;
  /** Work chat: bot channels (specs/bot-rooms.md). */
  openWorkChat?: () => void;
  /** Rooms (specs/model-rooms.md). */
  openRooms?: () => void;
  /** Remote Files: SFTP/WebDAV, sync, publishing, tunnels (specs/remote-files.md). */
  openRemoteFiles?: () => void;
  newRoom?: () => void;
  /** Notification center (specs/notification-center.md). */
  openNotificationCenter?: () => void;
  openWorkspace: () => void;
  openSettings: () => void;
  openSkillsSettings: () => void;
  openMcpSettings: () => void;
  /** Registers the default plugin marketplaces that are missing (specs/plugin-sources.md); null without a workspace. */
  restoreDefaultMarketplaces?: (() => void) | null;
  /** Row 2387: import fonts, colours and keybindings from another terminal. */
  importTerminalSettings?: () => void;
  switchTheme: () => void;
  switchColorTheme?: () => void;
  openFeedback: () => void | Promise<void>;
  exportLogs: () => void | Promise<void>;
  openProductDocs: () => void | Promise<void>;
  toggleSidebar: () => void;
  toggleTerminal: () => void;
  togglePreview: () => void;
  openTerminalTab: () => void;
  openBrowserTab: () => void;
  openReviewTab: () => void;
  /** Opens the Review pane and starts Review changes (specs/change-review.md). */
  reviewChanges?: () => void;
}

interface CreateQuickPickCommandsOptions {
  allowOpenWorkspace: boolean;
  supportsExportLogs?: boolean;
  isSidebarVisible: boolean;
  supportsEmbeddedBrowser?: boolean;
  supportsTerminal?: boolean;
  supportsReview?: boolean;
  themeTarget: "dark" | "dim" | "light";
  shortcuts: {
    newTask: string;
    newTemporaryTask?: string;
    openWorkspace: string;
    toggleSidebar: string;
    toggleTerminal: string;
    openSettings?: string;
    switchTheme?: string;
    openAgentManager?: string;
    openStudio?: string;
    openNotificationCenter?: string;
  };
  handlers: QuickPickCommandHandlers;
}

export function createQuickPickCommands({
  allowOpenWorkspace,
  supportsExportLogs = false,
  isSidebarVisible,
  supportsEmbeddedBrowser = true,
  supportsTerminal = true,
  supportsReview = true,
  themeTarget,
  shortcuts,
  handlers,
}: CreateQuickPickCommandsOptions): QuickPickCommand[] {
  const commands: QuickPickCommand[] = [
    {
      id: "new-task",
      sectionId: "suggested",
      titleId: "quickPick.command.newTask",
      icon: "message",
      shortcut: shortcuts.newTask,
      keywords: ["new", "task", "task", "The new task", "New construction tasks"],
      run: handlers.createTask,
    },
    {
      id: "open-workspace",
      sectionId: "suggested",
      titleId: "quickPick.command.openWorkspace",
      icon: "folder",
      shortcut: shortcuts.openWorkspace,
      keywords: ["open", "workspace", "folder", "project", "opened", "The folder", "The project"],
      disabled: !allowOpenWorkspace,
      run: handlers.openWorkspace,
    },
    {
      id: "settings",
      sectionId: "suggested",
      titleId: "quickPick.command.settings",
      icon: "settings",
      shortcut: shortcuts.openSettings,
      keywords: ["settings", "preferences", "configuration", "set up"],
      run: handlers.openSettings,
    },
    {
      id: "toggle-sidebar",
      sectionId: "panels",
      titleId: "quickPick.command.toggleSidebar",
      icon: isSidebarVisible ? "sidebarClose" : "sidebarOpen",
      shortcut: shortcuts.toggleSidebar,
      keywords: ["sidebar", "left sidebar", "toggle sidebar", "side bar", "The side bar", "Change the side bar"],
      run: handlers.toggleSidebar,
    },
    {
      id: "toggle-terminal",
      sectionId: "panels",
      titleId: "quickPick.command.toggleTerminal",
      icon: "terminal",
      shortcut: shortcuts.toggleTerminal,
      keywords: ["terminal", "shell", "console", "The Terminal", "panels", "panel"],
      run: handlers.toggleTerminal,
    },
    ...(supportsEmbeddedBrowser
      ? [
          {
            id: "toggle-preview",
            sectionId: "panels",
            titleId: "quickPick.command.togglePreview",
            icon: "browser",
            keywords: [
              "preview",
              "panels",
              "panel",
              "browser",
              "web",
              "show",
              "hide",
              "Preview",
              "browsers",
              "The web page",
              "Showing",
              "Hidden",
            ],
            run: handlers.togglePreview,
          } satisfies QuickPickCommand,
        ]
      : []),
    {
      id: "add-terminal-tab",
      sectionId: "panels",
      titleId: "quickPick.command.addTerminalTab",
      icon: "terminal",
      keywords: ["add", "terminal", "tab", "new terminal", "Adding a terminal", "Terminal Label"],
      run: handlers.openTerminalTab,
    },
    ...(supportsEmbeddedBrowser
      ? [
          {
            id: "add-browser-tab",
            sectionId: "panels",
            titleId: "quickPick.command.addBrowserTab",
            icon: "browser",
            keywords: ["add", "browser", "tab", "preview", "Add a browser", "The browser label"],
            run: handlers.openBrowserTab,
          } satisfies QuickPickCommand,
        ]
      : []),
    {
      id: "add-review-tab",
      sectionId: "panels",
      titleId: "quickPick.command.addReviewTab",
      icon: "diff",
      keywords: ["add", "review", "diff", "changes", "Add to review", "Review of label", "Changes"],
      run: handlers.openReviewTab,
    },
    ...(handlers.reviewChanges
      ? [
          {
            id: "review-changes",
            sectionId: "panels",
            titleId: "quickPick.command.reviewChanges",
            icon: "diff",
            keywords: ["review", "changes", "findings", "code review", "bugs"],
            run: handlers.reviewChanges,
          } satisfies QuickPickCommand,
        ]
      : []),
    {
      id: "switch-theme",
      sectionId: "configure",
      titleId:
        themeTarget === "dark"
          ? "quickPick.command.switchThemeToDark"
          : themeTarget === "dim"
            ? "quickPick.command.switchThemeToDim"
            : "quickPick.command.switchThemeToLight",
      icon: themeTarget === "dark" ? "themeDark" : themeTarget === "dim" ? "themeDim" : "themeLight",
      shortcut: shortcuts.switchTheme,
      keywords: ["appearance", "theme", "dark", "dim", "light", "The theme", "The dark", "light color"],
      run: handlers.switchTheme,
    },
    ...(handlers.switchColorTheme ? [{
      id: "switch-color-theme",
      sectionId: "configure",
      titleId: "quickPick.command.switchColorTheme",
      icon: "themeDim",
      keywords: ["appearance", "theme", "palette", "colors", "seasonal", "preview"],
      run: handlers.switchColorTheme,
    } satisfies QuickPickCommand] : []),
    ...(handlers.importTerminalSettings
      ? [
          {
            id: "import-terminal-settings",
            sectionId: "configure" as const,
            titleId: "quickPick.command.importTerminalSettings",
            icon: "terminal" as const,
            keywords: ["import", "terminal", "settings", "iterm", "alacritty", "kitty", "wezterm", "warp", "font", "keybindings"],
            run: handlers.importTerminalSettings,
          } satisfies QuickPickCommand,
        ]
      : []),
    {
      id: "skills-settings",
      sectionId: "configure",
      titleId: "quickPick.command.skills",
      icon: "skills",
      keywords: ["skills", "skill", "configuration", "Skills"],
      run: handlers.openSkillsSettings,
    },
    {
      id: "mcp-settings",
      sectionId: "configure",
      titleId: "quickPick.command.mcpServers",
      icon: "mcp",
      keywords: ["mcp", "server", "servers", "MCP", "The server"],
      run: handlers.openMcpSettings,
    },
    ...(handlers.restoreDefaultMarketplaces
      ? [
          {
            id: "restore-default-marketplaces",
            sectionId: "configure",
            titleId: "quickPick.command.restoreDefaultMarketplaces",
            icon: "download",
            keywords: ["marketplace", "marketplaces", "plugins", "default", "restore", "sources"],
            run: handlers.restoreDefaultMarketplaces,
          } satisfies QuickPickCommand,
        ]
      : []),
  ];

  if (handlers.createTemporaryTask) {
    commands.push({
      id: "new-temporary-task",
      sectionId: "chat",
      titleId: "quickPick.command.newTemporaryTask",
      icon: "message",
      ...(shortcuts.newTemporaryTask ? { shortcut: shortcuts.newTemporaryTask } : {}),
      keywords: ["temporary", "incognito", "private", "unsaved", "chat", "new"],
      run: handlers.createTemporaryTask,
    });
  }
  for (const [handler, id, titleId, icon, keywords] of [
    [handlers.copyTaskLink, "copy-task-link", "quickPick.command.copyTaskLink", "link", ["copy", "task", "link", "url", "share"]],
    [handlers.copyDraftLink, "copy-draft-link", "quickPick.command.copyDraftLink", "link", ["copy", "draft", "link", "prompt", "share", "new task"]],
    [handlers.copyPullRequestLink, "copy-pull-request-link", "quickPick.command.copyPullRequestLink", "link", ["copy", "pull request", "pr", "link", "url"]],
    [handlers.copyPullRequestNumber, "copy-pull-request-number", "quickPick.command.copyPullRequestNumber", "hash", ["copy", "pull request", "pr", "number", "#"]],
  ] as const) {
    if (handler) commands.push({ id, sectionId: "chat", titleId, icon, keywords: [...keywords], run: handler });
  }
  if (handlers.triageProblem) {
    commands.push({
      id: "triage-problem",
      sectionId: "chat",
      titleId: "quickPick.command.triageProblem",
      icon: "triage",
      keywords: ["triage", "troubleshoot", "problem", "bug", "help", "diagnose", "support", "issue"],
      run: handlers.triageProblem,
    });
  }
  if (handlers.copyConversationAsMarkdown) {
    commands.push({
      id: "copy-conversation-markdown",
      sectionId: "chat",
      titleId: "quickPick.command.copyConversationAsMarkdown",
      icon: "download",
      keywords: ["copy", "markdown", "conversation", "transcript", "export"],
      run: handlers.copyConversationAsMarkdown,
    });
  }
  if (handlers.exportConversation) {
    commands.push({
      id: "export-conversation",
      sectionId: "chat",
      titleId: "quickPick.command.exportConversation",
      icon: "download",
      keywords: ["export", "save", "markdown", "json", "conversation", "transcript"],
      run: handlers.exportConversation,
    });
  }
  // specs/present-deliverables.md
  if (handlers.openDeliverables) {
    commands.push({
      id: "open-deliverables",
      sectionId: "chat",
      titleId: "quickPick.command.openDeliverables",
      icon: "download",
      keywords: ["deliverables", "outputs", "files", "present", "save", "folder"],
      run: handlers.openDeliverables,
    });
  }
  if (handlers.openArtifactsGallery) {
    commands.push({
      id: "open-artifacts-gallery",
      sectionId: "chat",
      titleId: "quickPick.command.openArtifactsGallery",
      icon: "folder",
      keywords: ["gallery", "artifacts", "images", "outputs", "links", "search"],
      run: handlers.openArtifactsGallery,
    });
  }
  if (handlers.openDesignCanvas) {
    const keywords = ["design", "canvas", "prototype", "slides", "deck", "mockup", "motion", "movie", "audio"];
    commands.push({ id: "open-design-canvas", sectionId: "chat", titleId: "quickPick.command.openDesignCanvas", icon: "folder", keywords, run: handlers.openDesignCanvas });
  }
  if (handlers.toggleSidePane) {
    commands.push({
      id: "toggle-side-pane",
      sectionId: "panels",
      titleId: "quickPick.command.toggleSidePane",
      icon: "browser",
      keywords: ["side pane", "panel", "panels", "right pane", "show", "hide", "collapse", "expand"],
      run: handlers.toggleSidePane,
    });
  }
  if (handlers.openInEditor) {
    commands.push({
      id: "open-in-editor",
      sectionId: "panels",
      titleId: "quickPick.command.openInEditor",
      icon: "folder",
      keywords: ["open in", "editor", "vs code", "cursor", "xcode", "finder", "ide"],
      run: handlers.openInEditor,
    });
  }
  if (handlers.switchSidePaneDock) {
    commands.push({
      id: "switch-side-pane-dock",
      sectionId: "panels",
      titleId: "quickPick.command.switchSidePaneDock",
      icon: "browser",
      keywords: ["dock", "side pane", "left", "right", "layout", "move"],
      run: handlers.switchSidePaneDock,
    });
  }
  if (handlers.publishConversation) {
    commands.push({
      id: "publish-conversation",
      sectionId: "chat",
      titleId: "quickPick.command.publishConversation",
      icon: "download",
      keywords: ["publish", "share", "gist", "folder", "link", "conversation"],
      run: handlers.publishConversation,
    });
  }
  // specs/session-replay.md
  for (const [id, run, icon] of [
    ["replayTask", handlers.replayTask, "message"],
    ["openReplayFile", handlers.openReplayFile, "folder"],
  ] as const) {
    if (run) commands.push({ id, sectionId: "chat", titleId: `quickPick.command.${id}`, icon, keywords: ["replay", "playback", "recording", "timeline"], run });
  }
  if (handlers.openFeatureLessons) {
    commands.push({
      id: "open-feature-lessons",
      sectionId: "app",
      titleId: "quickPick.command.openFeatureLessons",
      icon: "book",
      keywords: ["lessons", "tutorial", "learn", "walkthrough", "plan mode", "hooks", "skills", "rewind", "help"],
      run: handlers.openFeatureLessons,
    });
  }
  if (handlers.togglePresentationMode) {
    commands.push({
      id: "toggle-presentation-mode",
      sectionId: "app",
      titleId: "quickPick.command.togglePresentationMode",
      icon: "settings",
      keywords: ["presentation", "screen share", "recording", "hide", "email", "privacy", "demo"],
      run: handlers.togglePresentationMode,
    });
  }
  if (handlers.openCheckpoints) {
    commands.push({
      id: "open-checkpoints",
      sectionId: "chat",
      titleId: "quickPick.command.openCheckpoints",
      icon: "diff",
      keywords: ["checkpoint", "restore", "rewind", "undo", "redo", "branch", "history"],
      run: handlers.openCheckpoints,
    });
  }
  if (handlers.newTaskFromRecipe) {
    commands.push({
      id: "new-task-from-recipe",
      sectionId: "chat",
      titleId: "quickPick.command.newTaskFromRecipe",
      icon: "message",
      keywords: ["recipe", "template", "new", "task", "parameters", "success check"],
      run: handlers.newTaskFromRecipe,
    });
  }
  if (handlers.newDocumentFromTemplate) {
    commands.push({
      id: "new-document-from-template",
      sectionId: "chat",
      titleId: "quickPick.command.newDocumentFromTemplate",
      icon: "message",
      keywords: ["template", "document", "word", "docx", "powerpoint", "pptx", "deck", "excel", "xlsx", "pdf", "memo", "report"],
      run: handlers.newDocumentFromTemplate,
    });
  }
  if (handlers.compareDocuments) {
    commands.push({
      id: "compare-documents",
      sectionId: "chat",
      titleId: "quickPick.command.compareDocuments",
      icon: "diff",
      keywords: ["compare", "documents", "files", "matrix", "table", "spreadsheet"],
      run: handlers.compareDocuments,
    });
  }
  if (handlers.scanDocuments) {
    commands.push({
      id: "scan-documents",
      sectionId: "chat",
      titleId: "quickPick.command.scanDocuments",
      icon: "book",
      keywords: ["scan", "scanner", "ocr", "pdf", "images", "photos", "pages", "searchable", "document"],
      run: handlers.scanDocuments,
    });
  }
  if (handlers.openMeetings) {
    commands.push({ id: "meetings", sectionId: "chat", titleId: "quickPick.command.meetings", icon: "book", keywords: ["meeting", "record", "transcript", "notes"], run: handlers.openMeetings });
  }
  if (handlers.shareProject) {
    const keywords = ["share", "project", "members", "team", "roles", "collaborate", "network"];
    commands.push({ id: "share-project", sectionId: "chat", titleId: "quickPick.command.shareProject", icon: "message", keywords, run: handlers.shareProject });
  }
  if (handlers.openLessons) {
    commands.push({ id: "lessons", sectionId: "chat", titleId: "quickPick.command.lessons", icon: "book", keywords: ["lesson", "teach", "class", "learner", "roster", "practice"], run: handlers.openLessons });
  }
  if (handlers.openRoleBudget) {
    commands.push({ id: "role-budget", sectionId: "chat", titleId: "quickPick.command.roleBudget", icon: "book", keywords: ["roles", "budget", "permissions", "approve", "audit", "admin"], run: handlers.openRoleBudget });
  }
  if (handlers.openGuardianLink) {
    commands.push({ id: "guardian-link", sectionId: "chat", titleId: "quickPick.command.guardianLink", icon: "book", keywords: ["guardian", "parent", "learner", "quiet hours", "controls"], run: handlers.openGuardianLink });
  }
  if (handlers.openContinuingEducation) {
    const keywords = ["continuing education", "CME", "CPD", "credits", "learning record", "evidence", "export"];
    commands.push({ id: "continuing-education", sectionId: "chat", titleId: "quickPick.command.continuingEducation", icon: "book", keywords, run: handlers.openContinuingEducation });
  }
  if (handlers.joinSharedConversation) {
    const keywords = ["join", "shared", "conversation", "collab", "group", "invitation", "guest"];
    commands.push({ id: "join-shared-conversation", sectionId: "chat", titleId: "quickPick.command.joinSharedConversation", icon: "message", keywords, run: handlers.joinSharedConversation });
  }
  if (handlers.openTaskEvidence) {
    commands.push({ id: "task-evidence", sectionId: "chat", titleId: "quickPick.command.taskEvidence", icon: "diff", keywords: ["evidence", "receipts", "readiness", "verified", "checks"], run: handlers.openTaskEvidence });
  }
  if (handlers.openProjectBriefing) {
    commands.push({ id: "project-briefing", sectionId: "chat", titleId: "quickPick.command.projectBriefing", icon: "book", keywords: ["catch me up", "briefing", "project", "summary"], run: handlers.openProjectBriefing });
  }
  if (handlers.openProjectKnowledge) {
    commands.push({
      id: "project-knowledge",
      sectionId: "configure",
      titleId: "quickPick.command.projectKnowledge",
      icon: "book",
      keywords: ["agents.md", "instructions", "knowledge", "pin", "context", "project"],
      run: handlers.openProjectKnowledge,
    });
  }
  if (handlers.importTask) {
    const keywords = ["import", "bundle", "claude code", "codex", "session", "jsonl", "task"];
    commands.push({ id: "import-task", sectionId: "chat", titleId: "quickPick.command.importTask", icon: "message", keywords, run: handlers.importTask });
  }
  if (handlers.autoModeSetup) {
    const keywords = ["auto mode", "auto-review", "approval", "reviewer", "classifier", "permissions", "setup"];
    commands.push({ id: "auto-mode-setup", sectionId: "chat", titleId: "quickPick.command.autoModeSetup", icon: "message", keywords, run: handlers.autoModeSetup });
  }
  if (handlers.checkoutPullRequest) {
    const keywords = ["pull request", "pr", "github", "checkout", "worktree", "review"];
    const titleId = "quickPick.command.checkoutPullRequest";
    commands.push({ id: "checkout-pull-request", sectionId: "chat", titleId, icon: "diff", keywords, run: handlers.checkoutPullRequest });
  }
  if (handlers.searchLocalFiles) {
    const keywords = ["search", "files", "find", "photos", "images", "video", "documents", "spotlight", "meaning"];
    commands.push({ id: "search-local-files", sectionId: "navigation", titleId: "quickPick.command.searchLocalFiles", icon: "folder", keywords, run: handlers.searchLocalFiles });
  }
  if (handlers.openUsage) {
    commands.push({ id: "open-usage", sectionId: "configure", titleId: "quickPick.command.openUsage", icon: "settings", keywords: ["usage", "tokens", "cost", "spend", "limits", "quota"], run: handlers.openUsage });
  }
  if (handlers.openAppearanceSettings) {
    commands.push({ id: "open-appearance-settings", sectionId: "configure", titleId: "quickPick.command.openAppearanceSettings", icon: "settings", keywords: ["appearance", "theme", "font", "density", "colors", "dark", "light"], run: handlers.openAppearanceSettings });
  }
  if (handlers.cloneProject) {
    commands.push({ id: "clone-project", sectionId: "suggested", titleId: "quickPick.command.cloneProject", icon: "gitClone", keywords: ["clone", "project", "repository", "repo", "git", "github", "add"], run: handlers.cloneProject });
  }
  if (handlers.deleteProjectData) {
    const keywords = ["delete", "purge", "project", "data", "forget", "remove", "storage", "privacy"];
    commands.push({ id: "delete-project-data", sectionId: "configure", titleId: "quickPick.command.deleteProjectData", icon: "settings", keywords, run: handlers.deleteProjectData });
  }
  if (handlers.createGitTagAtHead) {
    const keywords = ["git", "tag", "release", "version", "head", "annotated"];
    const titleId = "quickPick.command.createGitTagAtHead";
    commands.push({ id: "git-create-tag-at-head", sectionId: "chat", titleId, icon: "diff", keywords, run: handlers.createGitTagAtHead });
  }
  const openGitWorkbenchView = handlers.openGitWorkbenchView;
  if (openGitWorkbenchView) {
    for (const entry of GIT_PALETTE_COMMANDS) {
      const { id, titleId, keywords, kind } = entry;
      commands.push({ id, sectionId: "chat", titleId, icon: "diff", keywords, run: () => openGitWorkbenchView(kind) });
    }
  }
  if (handlers.openRunnerTasks) {
    const keywords = ["runner", "cloud", "remote", "ssh", "task", "submit", "diff", "apply", "codex cloud"];
    commands.push({ id: "runner-tasks", sectionId: "chat", titleId: "quickPick.command.runnerTasks", icon: "diff", keywords, run: handlers.openRunnerTasks });
  }
  if (handlers.openAgentManager) {
    commands.push({
      id: "open-agent-manager",
      sectionId: "navigation",
      titleId: "quickPick.command.openAgentManager",
      icon: "agents",
      ...(shortcuts.openAgentManager ? { shortcut: shortcuts.openAgentManager } : {}),
      keywords: ["agent", "manager", "running", "tasks", "subagents", "workflows", "approvals"],
      run: handlers.openAgentManager,
    });
  }
  if (handlers.openStudio) {
    commands.push({
      id: "open-studio",
      sectionId: "navigation",
      titleId: "quickPick.command.openStudio",
      icon: "agents",
      ...(shortcuts.openStudio ? { shortcut: shortcuts.openStudio } : {}),
      keywords: ["studio", "model", "train", "fine-tune", "adapter", "merge", "quantize", "evaluate", "project", "make a model"],
      run: handlers.openStudio,
    });
  }
  if (handlers.openParityLedger) {
    commands.push({
      id: "open-parity-ledger",
      sectionId: "navigation",
      titleId: "quickPick.command.openParityLedger",
      icon: "agents",
      keywords: ["parity", "ledger", "audit", "comparison", "features", "export", "report", "matrix", "client"],
      run: handlers.openParityLedger,
    });
  }
  // Side pane actions: the same verbs as the pane's More pane actions menu, so a narrow pane loses no action.
  if (handlers.runSidePaneCommand) {
    const run = handlers.runSidePaneCommand;
    for (const command of SIDE_PANE_COMMANDS) {
      commands.push({
        id: `side-pane-${command}`,
        sectionId: "panels",
        titleId: `quickPick.command.sidePane.${command}`,
        icon: "splitPane",
        keywords: ["side pane", "panel", "surface", "tools", "split", "group", command.replace("-", " ")],
        run: () => run(command),
      });
    }
  }
  // Simulator toolbar actions (specs/clean-pro-ui.md phase 4b): the same verbs as the Device screen pane's icon buttons.
  if (handlers.runSimulatorCommand) {
    const run = handlers.runSimulatorCommand;
    for (const command of SIMULATOR_COMMANDS) {
      commands.push({
        id: `simulator-${command.replace("_", "-")}`,
        sectionId: "panels",
        titleId: `quickPick.command.simulator.${command}`,
        icon: "device",
        keywords: ["device", "simulator", "ios", "iphone", "phone", command.replace("_", " ")],
        run: () => run(command),
      });
    }
  }
  // Rooms (specs/model-rooms.md).
  if (handlers.openRemoteFiles) commands.push({ id: "open-remote-files", sectionId: "navigation", titleId: "quickPick.command.openRemoteFiles", icon: "folder", keywords: ["remote", "sftp", "webdav", "s3", "ftp", "ssh", "transfer", "upload", "download", "sync", "publish", "tunnel", "port forward", "socks", "rename"], run: handlers.openRemoteFiles });
  if (handlers.openWorkChat) commands.push({ id: "open-work-chat", sectionId: "navigation", titleId: "quickPick.command.openWorkChat", icon: "message", keywords: ["work chat", "bots", "channels", "slack", "teams", "messenger", "teammates"], run: handlers.openWorkChat });
  if (handlers.openCouncil) commands.push({ id: "open-council", sectionId: "navigation", titleId: "quickPick.command.openCouncil", icon: "message", keywords: ["council", "deliberation", "rubric", "hill climb"], run: handlers.openCouncil });
  if (handlers.newCouncil) commands.push({ id: "new-council", sectionId: "navigation", titleId: "quickPick.command.newCouncil", icon: "message", keywords: ["council", "blind round", "review", "chair"], run: handlers.newCouncil });
  if (handlers.openRooms) commands.push({ id: "open-rooms", sectionId: "navigation", titleId: "quickPick.command.openRooms", icon: "message", keywords: ["rooms", "debate", "chat", "live"], run: handlers.openRooms });
  if (handlers.newRoom) commands.push({ id: "new-room", sectionId: "chat", titleId: "quickPick.command.newRoom", icon: "message", keywords: ["room", "debate", "live chat", "talk to each other"], run: handlers.newRoom });
  if (handlers.openNotificationCenter) {
    commands.push({
      id: "open-notification-center",
      sectionId: "navigation",
      titleId: "quickPick.command.openNotificationCenter",
      icon: "bell",
      ...(shortcuts.openNotificationCenter ? { shortcut: shortcuts.openNotificationCenter } : {}),
      keywords: ["notifications", "bell", "unread", "finished", "approvals", "alerts"],
      run: handlers.openNotificationCenter,
    });
  }
  if (handlers.nextAttentionTask) {
    commands.push({
      id: "next-attention-task",
      sectionId: "navigation",
      titleId: "quickPick.command.nextAttentionTask",
      icon: "message",
      keywords: ["next", "attention", "approval", "waiting", "unread", "question"],
      run: handlers.nextAttentionTask,
    });
  }

  commands.push({
    id: "feedback",
    sectionId: "app",
    titleId: "quickPick.command.feedback",
    icon: "feedback",
    keywords: ["feedback", "issue", "bug", "report", "feature request", "support"],
    run: handlers.openFeedback,
  });

  if (supportsExportLogs) {
    commands.push({
      id: "export-logs",
      sectionId: "app",
      titleId: "quickPick.command.exportLogs",
      icon: "download",
      keywords: ["export", "logs", "diagnostics", "support"],
      run: handlers.exportLogs,
    });
  }

  commands.push({
    id: "product-docs",
    sectionId: "app",
    titleId: "quickPick.command.productDocs",
    icon: "book",
    keywords: ["docs", "documentation", "product docs", "Documents", "Product Documents"],
    run: handlers.openProductDocs,
  });

  return dedupeQuickPickCommands(
    commands.filter(
      (command) =>
        (supportsTerminal ||
          (command.id !== "toggle-terminal" && command.id !== "add-terminal-tab")) &&
        (supportsReview || command.id !== "add-review-tab"),
    ),
  );
}

/**
 * One result per command: entries with the same id or the same title are shown once (the first,
 * in section order), so the palette never lists or highlights "Settings" twice.
 */
export function dedupeQuickPickCommands(commands: readonly QuickPickCommand[]): QuickPickCommand[] {
  const seenIds = new Set<string>();
  const seenTitles = new Set<string>();
  return commands.filter((command) => {
    if (seenIds.has(command.id) || seenTitles.has(command.titleId)) return false;
    seenIds.add(command.id);
    seenTitles.add(command.titleId);
    return true;
  });
}
