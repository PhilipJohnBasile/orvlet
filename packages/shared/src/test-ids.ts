/**
 * Unified management of all data-testid values; UI components and E2E tests share this single source.
 * When adding a testid, add it to this file and do not hard-code the string in the component.
 * Each item needs a short English note.
 */

// App
/** Sidebar footer app menu trigger (local preferences and app actions; not an account menu) */
export const TID_APP_MENU_TRIGGER = "app-menu-trigger";
/** The top navigation bar */
export const TID_APP_HEADER = "app-header";
/** Subject switch button */
export const TID_THEME_TOGGLE = "theme-toggle";
/** Remove the login button */
export const TID_LOGOUT_BUTTON = "logout-button";
/** The clear terminal switch button */
export const TID_TERMINAL_TOGGLE = "terminal-toggle";
export const TID_SIDE_PANE_TOGGLE = "side-pane-toggle";
/** Terminal Panel Close the button */
export const TID_TERMINAL_CLOSE_BUTTON = "terminal-close-button";
/** The browser is clearly hidden by switching the button */
export const TID_BROWSER_TOGGLE = "browser-toggle";
/** Git Remove the button */
export const TID_GIT_TOGGLE = "git-toggle";
/** The browser panel container */
export const TID_BROWSER_PANE = "browser-pane";
/** The browser panel shuts the button */
export const TID_BROWSER_CLOSE_BUTTON = "browser-close-button";
/** Git Panel container */
export const TID_GIT_PANE = "git-pane";
/** Git The panel shuts the button */
export const TID_GIT_CLOSE_BUTTON = "git-close-button";
/** Top of Git Submit or push the master entrance */
export const TID_GIT_ACTION_TRIGGER = "git-action-trigger";
/** Git Submit the window */
export const TID_GIT_COMMIT_DIALOG = "git-commit-dialog";
/** Git Submit information in the input box */
export const TID_GIT_COMMIT_MESSAGE_INPUT = "git-commit-message-input";
/** Git Submit information to a button */
export const TID_GIT_COMMIT_GENERATE_BUTTON = "git-commit-generate-button";
/** Git Delivery window contains the uninterrupted change switch */
export const TID_GIT_COMMIT_INCLUDE_UNSTAGED = "git-commit-include-unstaged";
/** Git Submit the window Command List of actions */
export const TID_GIT_COMMIT_ACTION_COMMAND = "git-commit-action-command";
/** Git Submit the bottom of the window (Dynamic Backpack for Movement) id) */
export const TID_GIT_COMMIT_ACTION_ITEM = "git-commit-action-item";
/** The browser address bar entrance box */
export const TID_BROWSER_ADDRESS_INPUT = "browser-address-input";
/** The browser reverse button */
export const TID_BROWSER_BACK_BUTTON = "browser-back-button";
/** The browser advances the button */
export const TID_BROWSER_FORWARD_BUTTON = "browser-forward-button";
/** Update the browser button */
export const TID_BROWSER_REFRESH_BUTTON = "browser-refresh-button";
/** Free browser size mode button */
export const TID_BROWSER_RESPONSIVE_BUTTON = "browser-responsive-button";
/** Free browser size view */
export const TID_BROWSER_RESPONSIVE_VIEWPORT = "browser-responsive-viewport";
/** Free browser size top control bar */
export const TID_BROWSER_RESPONSIVE_TOOLBAR = "browser-responsive-toolbar";
/** Free browser size width input box */
export const TID_BROWSER_RESPONSIVE_WIDTH_INPUT = "browser-responsive-width-input";
/** Browser Free Size High Input Box */
export const TID_BROWSER_RESPONSIVE_HEIGHT_INPUT = "browser-responsive-height-input";
/** Free browser size scalers */
export const TID_BROWSER_RESPONSIVE_ZOOM_SELECT = "browser-responsive-zoom-select";
/** Free browser size shortening option (dynamic back-to-face zoom The value) */
export const TID_BROWSER_RESPONSIVE_ZOOM_OPTION = "browser-responsive-zoom-option";
/** The browser free size shrinking after the painting plate occupies the place */
export const TID_BROWSER_RESPONSIVE_SCALED_FRAME = "browser-responsive-scaled-frame";
/** Free browser size on the left */
export const TID_BROWSER_RESPONSIVE_RESIZE_LEFT = "browser-responsive-resize-left";
/** Free browser size on the right side */
export const TID_BROWSER_RESPONSIVE_RESIZE_WIDTH = "browser-responsive-resize-width";
/** Free browser size upward tracking */
export const TID_BROWSER_RESPONSIVE_RESIZE_TOP = "browser-responsive-resize-top";
/** The browser free size to the bottom */
export const TID_BROWSER_RESPONSIVE_RESIZE_HEIGHT = "browser-responsive-resize-height";
/** Free browser size left top corner tracking area */
export const TID_BROWSER_RESPONSIVE_RESIZE_CORNER_TOP_LEFT =
  "browser-responsive-resize-corner-top-left";
/** Free browser size upper right corner drawing area */
export const TID_BROWSER_RESPONSIVE_RESIZE_CORNER_TOP_RIGHT =
  "browser-responsive-resize-corner-top-right";
/** Free browser size left bottom corner tracking area */
export const TID_BROWSER_RESPONSIVE_RESIZE_CORNER_BOTTOM_LEFT =
  "browser-responsive-resize-corner-bottom-left";
/** Free browser size right-down corner drawing area */
export const TID_BROWSER_RESPONSIVE_RESIZE_CORNER = "browser-responsive-resize-corner";
/** Browser Web Elements Select the button */
export const TID_BROWSER_ELEMENT_PICKER_BUTTON = "browser-element-picker-button";
export const TID_BROWSER_COMMENT_BUTTON = "browser-comment-button";
export const TID_BROWSER_LIVE_CSS_BUTTON = "browser-live-css-button";
export const TID_BROWSER_COMMENTS_BAR = "browser-comments-bar";
export const TID_BROWSER_LIVE_CSS_PANEL = "browser-live-css-panel";
/** Browser address bar more operation button */
export const TID_BROWSER_MORE_BUTTON = "browser-more-button";
/** The browser opens the menu item in the default browser */
export const TID_BROWSER_OPEN_EXTERNAL_ITEM = "browser-open-external-item";
/** The browser opens the debugging tool button */
export const TID_BROWSER_DEVTOOLS_BUTTON = "browser-devtools-button";
/** Browser Web page view */
export const TID_BROWSER_WEBVIEW = "browser-webview";
/** Browsing page charging failed readable errors */
export const TID_BROWSER_LOAD_ERROR = "browser-load-error";
/** Browser Loading Certificate in Failed Error Mode */
export const TID_BROWSER_LOAD_ERROR_CERT_HINT = "browser-load-error-cert-hint";
/** Preview of Panel container */
export const TID_PREVIEW_PANE = "preview-pane";
/** Preview Panel Close the button */
export const TID_PREVIEW_CLOSE_BUTTON = "preview-close-button";
/** View a button on the panel */
export const TID_PREVIEW_PREV_BUTTON = "preview-prev-button";
/** Preview the next button */
export const TID_PREVIEW_NEXT_BUTTON = "preview-next-button";
/** Tool call "View Code" button */
export const TID_TOOL_CODE_VIEWER_BUTTON = "tool-code-viewer-button";
/** The tool calls the summary line trigger the button (dynamic back-to-line) toolId) */
export const TID_TOOL_SUMMARY_TRIGGER = "tool-summary-trigger";

// Terminal
/** Terminal container */
export const TID_TERMINAL = "terminal";

// SSHDialog
/** opened SSH Connect the boot button */
export const TID_SSH_CONNECT_TRIGGER = "ssh-connect-trigger";
/** SSH Connecting the window container */
export const TID_SSH_DIALOG = "ssh-dialog";
/** Remote connection to switch SSH */
export const TID_REMOTE_KIND_SSH = "remote-kind-ssh";
/** Remote connection to switch WSL */
export const TID_REMOTE_KIND_WSL = "remote-kind-wsl";
/** Remote connection to switch Docker */
export const TID_REMOTE_KIND_DOCKER = "remote-kind-docker";
/** SSH The host address entrance box */
export const TID_SSH_HOST_INPUT = "ssh-host-input";
/** SSH Port number entrance box */
export const TID_SSH_PORT_INPUT = "ssh-port-input";
/** SSH User Name Input Box */
export const TID_SSH_USERNAME_INPUT = "ssh-username-input";
/** SSH config alias Choose the box */
export const TID_SSH_CONFIG_ALIAS_SELECT = "ssh-config-alias-select";
/** SSH Password Input Box */
export const TID_SSH_PASSWORD_INPUT = "ssh-password-input";
/** SSH Private key route entrance box */
export const TID_SSH_PRIVATE_KEY_INPUT = "ssh-private-key-input";
/** SSH Method of certification: password */
export const TID_SSH_AUTH_PASSWORD = "ssh-auth-password";
/** SSH Certification method: private key */
export const TID_SSH_AUTH_PRIVATE_KEY = "ssh-auth-private-key";
/** WSL Publishing selection box */
export const TID_WSL_DISTRO_SELECT = "wsl-distro-select";
/** WSL Linux User entrance box */
export const TID_WSL_USER_INPUT = "wsl-user-input";
/** Docker The box selection */
export const TID_DOCKER_CONTAINER_SELECT = "docker-container-select";
/** Docker Name of container/ID The entrance box */
export const TID_DOCKER_CONTAINER_INPUT = "docker-container-input";
/** SSH Connect the confirmation button */
export const TID_SSH_CONNECT_BUTTON = "ssh-connect-button";
/** SSH The window cancell the button */
export const TID_SSH_CANCEL_BUTTON = "ssh-cancel-button";

// Sidebar
/** Side bar container */
export const TID_SIDEBAR = "sidebar";
/** Sidebar opens workspace buttons */
export const TID_WORKSPACE_OPEN_BUTTON = "workspace-open-button";
/** Sidebar Workspace List */
export const TID_WORKSPACE_LIST = "workspace-list";
/** Sidebar Workspace entry (Dynamic suffix as workspacePath) */
export const TID_WORKSPACE_ITEM = "workspace-item";
/** Sidebar Close Workspace button (Dynamic Suffix as workspacePath) */
export const TID_WORKSPACE_CLOSE = "workspace-close";
/** Dialogue Secondary Division in Project View */
export const TID_CONVERSATION_SECTION = "conversation-section";
/** Project Secondary Division in Project View */
export const TID_PROJECT_SECTION = "project-section";
/** Dialogue Division new task button */
export const TID_CONVERSATION_NEW_TASK = "conversation-new-task";
/** Project section Add menu button */
export const TID_PROJECT_ADD = "project-add";
/** Composer workspace Choose the trigger */
export const TID_COMPOSER_WORKSPACE_TRIGGER = "composer-workspace-trigger";
/** Composer workspace Remote access to the menu */
export const TID_COMPOSER_REMOTE_CONNECTION = "composer-remote-connection";
/** Composer Current project disconnect button */
export const TID_COMPOSER_PROJECT_DETACH = "composer-project-detach";
/** Composer workspace Non-project work entrance in the menu */
export const TID_COMPOSER_WORK_OUTSIDE_PROJECT = "composer-work-outside-project";
// ChatView
/** Chat View container */
export const TID_CHAT_VIEW = "chat-view";
/** Chatting News List */
export const TID_CHAT_MESSAGES = "chat-messages";
/** Chatting error over the entrance area */
export const TID_CHAT_ERROR_BANNER = "chat-error-banner";
/** Hook Block the error detail button */
export const TID_CHAT_ERROR_DETAILS_BUTTON = "chat-error-details-button";
/** Hook Blocks the errors of the left-sided icon */
export const TID_CHAT_ERROR_HOOK_ICON = "chat-error-hook-icon";
/** Chat container */
export const TID_CHAT_EMPTY = "chat-empty";
/** Chatting in the box */
export const TID_CHAT_INPUT = "chat-input";
/** Chat the button */
export const TID_CHAT_ATTACHMENT_BUTTON = "chat-attachment-button";
/** Chatting Additional Menu */
export const TID_CHAT_ATTACHMENT_MENU_ITEM = "chat-attachment-menu-item";
/** Row 2503: Attach a folder menu item */
export const TID_CHAT_ATTACHMENT_FOLDER_MENU_ITEM = "chat-attachment-folder-menu-item";
/** Send the chat button */
export const TID_CHAT_SEND_BUTTON = "chat-send-button";
/** Stop the button */
export const TID_CHAT_STOP_BUTTON = "chat-stop-button";
/** Chateau Loading Instructor */
export const TID_CHAT_LOADING = "chat-loading";
/** Chatting upper right corner status summary panel */
export const TID_CHAT_SUMMARY_PANEL = "chat-summary-panel";
/** Conversation to Compressed timeline The line (the dynamic line) inputId or operationId) */
export const TID_CHAT_COMPACT_MARKER = "chat-compact-marker";
/** Compressing the word failure/Repeat test button after interruption inputId or operationId) */
export const TID_CHAT_COMPACT_RETRY_BUTTON = "chat-compact-retry-button";
/** Talk to goal verification timeline The line (the dynamic line) targetId:goalIteration or verificationId) */
export const TID_CHAT_GOAL_VERIFICATION_MARKER = "chat-goal-verification-marker";
/** Chatting panel */
export const TID_CHAT_QUEUE_PANEL = "chat-queue-panel";
/** The chatting team (Dynamic after chatting) queueItemId) */
export const TID_CHAT_QUEUE_ITEM = "chat-queue-item";
/** Chatting team content (Dynamic backing for queueItemId) */
export const TID_CHAT_QUEUE_ITEM_CONTENT = "chat-queue-item-content";
/** The chat team column immediately sends the button (Dynamic backpacking to queueItemId) */
export const TID_CHAT_QUEUE_SEND_NOW_BUTTON = "chat-queue-send-now-button";
/** The chat team listed the Edit button (Dynamic Backpacked to queueItemId) */
export const TID_CHAT_QUEUE_EDIT_BUTTON = "chat-queue-edit-button";
/** Chatting team column Edit entrance box (Dynamic post-chatting box) queueItemId) */
export const TID_CHAT_QUEUE_EDIT_INPUT = "chat-queue-edit-input";
/** Chatting team column Edit Save button (Dynamic Backpacked by queueItemId) */
export const TID_CHAT_QUEUE_EDIT_SAVE_BUTTON = "chat-queue-edit-save-button";
/** Chatting team editing the button to cancel (Dynamic postlist for queueItemId) */
export const TID_CHAT_QUEUE_EDIT_CANCEL_BUTTON = "chat-queue-edit-cancel-button";
/** The chat team column delete the button (Dynamic backpacking) queueItemId) */
export const TID_CHAT_QUEUE_REMOVE_BUTTON = "chat-queue-remove-button";
/** The chatting team sets the handheld (dynamic back shape for queueItemId) */
export const TID_CHAT_QUEUE_DRAG_HANDLE = "chat-queue-drag-handle";
/** Chat User Message Container (Dynamic Backpacking) messageId) */
export const TID_CHAT_USER_MESSAGE = "chat-user-message";
/** Chatting Assistant Message Container (Dynamic Backpacking) messageId) */
export const TID_CHAT_ASSISTANT_MESSAGE = "chat-assistant-message";
/** Chatting Assistant News History Closer (Dynamic Backpacking) historyStateKey) */
export const TID_CHAT_ASSISTANT_HISTORY_TRIGGER = "chat-assistant-history-trigger";
/** Chatting Assistant News History Overlapping Content (Dynamic Backpacking) historyStateKey) */
export const TID_CHAT_ASSISTANT_HISTORY_CONTENT = "chat-assistant-history-content";
/** Independent background results rounds task title (dynamic background title) turn key) */
export const TID_CHAT_BACKGROUND_RESULT_TITLE = "chat-background-result-title";
/** Chatting tool calling blocks container (dynamic backpacking for toolCallId) */
export const TID_CHAT_TOOL_CALL_BLOCK = "chat-tool-call-block";
/** Chat User Messages Edit button (Dynamic Backpacked) messageId) */
export const TID_CHAT_MESSAGE_EDIT_BUTTON = "chat-message-edit-button";
/** Chat User Messages Edit Input Box (Dynamic Backpacked) messageId) */
export const TID_CHAT_MESSAGE_EDIT_INPUT = "chat-message-edit-input";
/** Chat User Message Editor send the button (Dynamic Backpacking) messageId) */
export const TID_CHAT_MESSAGE_EDIT_SUBMIT = "chat-message-edit-submit";
/** Chat User Message Editor Cancel button (Dynamic Backpacked) messageId) */
export const TID_CHAT_MESSAGE_EDIT_CANCEL = "chat-message-edit-cancel";
/** Chat Assistant News fork The button (Dynamic Backup) messageId) */
export const TID_CHAT_MESSAGE_FORK_BUTTON = "chat-message-fork-button";
/** Chatting Change Summary Cancel/Re-apply the button (Dynamic Backup) messageId) */
export const TID_CHAT_CHANGE_SUMMARY_TOGGLE_FILES_BUTTON =
  "chat-change-summary-toggle-files-button";
/** Chatting Input Box Pre-Signs Panel */
export const TID_PROMPT_SUGGESTION_PANEL = "prompt-suggestion-panel";
/** Chatting Input Box Pre-Chickup Tips Grouping (Dynamic Backup Tips to Grouping) id) */
export const TID_PROMPT_SUGGESTION_SECTION = "prompt-suggestion-section";
/** Chatting Input Box Pre-Chick Option (Dynamic After Chick Option) id) */
export const TID_PROMPT_SUGGESTION_OPTION = "prompt-suggestion-option";
/** Chat entrance box prefix indicates the state line (dynamic postfix is grouped id) */
export const TID_PROMPT_SUGGESTION_STATUS = "prompt-suggestion-status";

// TaskList
/** task-list container */
export const TID_TASK_LIST = "task-list";
/** The new task button */
export const TID_TASK_NEW_BUTTON = "task-new-button";
/** task-list entry (dynamic suffix: taskId) */
export const TID_TASK_ITEM = "task-item";
/** empty task-list state */
export const TID_TASK_EMPTY = "task-empty";
/** The task archive button (Dynamic Backup) taskId) */
export const TID_TASK_ARCHIVE = "task-archive";
/** settings entry button below the task list */
export const TID_TASK_SETTINGS_BUTTON = "task-settings-button";

// Settings
/** Set the page container */
export const TID_SETTINGS_PAGE = "settings-page";
/** Set page returns workspace button */
export const TID_SETTINGS_BACK_BUTTON = "settings-back-button";
/** Settings sidebar entry that opens the import-from-other-agents dialog. */
export const TID_SETTINGS_EXTERNAL_AGENT_IMPORT_BUTTON = "settings-external-agent-import-button";
/** Set the page left side section entrance (Dynamic back shape to section id) */
export const TID_SETTINGS_SECTION_NAV = "settings-section-nav";
/** Improved in the regular setting Find/Grep Connecting */
export const TID_SETTINGS_NATIVE_SEARCH_SWITCH = "settings-native-search-switch";
/** Settings → General → Notifications: level select per event (suffix: event id). */
export const TID_SETTINGS_NOTIFICATION_LEVEL_SELECT = "settings-notification-level";
/** Settings → General → Notifications: sound switch per event (suffix: event id). */
export const TID_SETTINGS_NOTIFICATION_SOUND_SWITCH = "settings-notification-sound";
export const TID_SETTINGS_NOTIFICATION_SOUND_CHOICE = "settings-notification-sound-choice";
/** Settings → General → Notifications: Dock bounce switch (macOS). */
export const TID_SETTINGS_NOTIFICATION_DOCK_BOUNCE_SWITCH = "settings-notification-dock-bounce";
/** Settings → Appearance: appearance preference control (suffix: field name). */
export const TID_SETTINGS_APPEARANCE_CONTROL = "settings-appearance-control";
/** Settings → Privacy & network: Touch ID for high-risk approvals switch. */
export const TID_SETTINGS_HIGH_RISK_VERIFICATION_SWITCH = "settings-high-risk-verification";
/** Folder trust prompt dialog and its choices. */
export const TID_FOLDER_TRUST_PROMPT = "folder-trust-prompt";
export const TID_FOLDER_TRUST_ACCEPT = "folder-trust-accept";
export const TID_FOLDER_TRUST_DECLINE = "folder-trust-decline";
/** Settings → Hooks: folder trust card toggle button. */
export const TID_SETTINGS_FOLDER_TRUST_TOGGLE = "settings-folder-trust-toggle";
// Settings → Instructions & rules (specs/config-inheritance.md)
export const TID_SETTINGS_INSTRUCTIONS_RULES_RESCAN = "settings-instructions-rules-rescan";
export const TID_SETTINGS_INSTRUCTIONS_RULES_SOURCE = "settings-instructions-rules-source";
export const TID_SETTINGS_INSTRUCTIONS_RULES_ITEM = "settings-instructions-rules-item";
export const TID_SETTINGS_INSTRUCTIONS_RULES_REVIEW = "settings-instructions-rules-review";
export const TID_SETTINGS_INSTRUCTIONS_RULES_APPROVE = "settings-instructions-rules-approve";
/** Read-only input box for data storage in general settings */
export const TID_SETTINGS_DATA_BASE_DIR_INPUT = "settings-data-base-dir-input";
/** Select the data storage route directory button in the usual settings */
export const TID_SETTINGS_DATA_BASE_DIR_BROWSE = "settings-data-base-dir-browse";
/** Data storage path in the regular settings Save the button */
export const TID_SETTINGS_DATA_BASE_DIR_SAVE = "settings-data-base-dir-save";
/** Data storage route in the regular settings/to restart/The failure state */
export const TID_SETTINGS_DATA_BASE_DIR_STATUS = "settings-data-base-dir-status";
/** Data & storage: the resolved data folder path */
export const TID_SETTINGS_DATA_FOLDER_PATH = "settings-data-folder-path";
/** Data & storage: reveal the data folder in the file manager */
export const TID_SETTINGS_DATA_FOLDER_REVEAL = "settings-data-folder-reveal";
/** Privacy & network: the read-only "What leaves this Mac" summary */
export const TID_SETTINGS_EGRESS_SUMMARY = "settings-egress-summary";
/** Privacy & network: one provider row in the egress summary (suffix = provider id) */
export const TID_SETTINGS_EGRESS_PROVIDER_ROW = "settings-egress-provider-row";
/** Privacy & network: keep complete model input/output switch */
export const TID_SETTINGS_MODEL_IO_RETENTION_SWITCH = "settings-model-io-retention-switch";
/** Diagnostics: export logs button */
export const TID_SETTINGS_DIAGNOSTICS_EXPORT_LOGS = "settings-diagnostics-export-logs";
/** Diagnostics: reveal the log folder in the file manager */
export const TID_SETTINGS_DIAGNOSTICS_LOG_FOLDER = "settings-diagnostics-log-folder";
/** Diagnostics: open the resource manager window */
export const TID_SETTINGS_DIAGNOSTICS_RESOURCE_MANAGER = "settings-diagnostics-resource-manager";
/** Diagnostics: open the About window with version details */
export const TID_SETTINGS_DIAGNOSTICS_ABOUT = "settings-diagnostics-about";
/** The Resource Manager Top tab (suffix=cpu|memory|storage) */
export const TID_RESOURCE_MANAGER_TAB = "resource-manager-tab";
/** Resource Manager Storage tab: Section container */
export const TID_RESOURCE_MANAGER_STORAGE_SECTION = "resource-manager-storage-section";
/** Resource Manager Storage tab: Total usage number */
export const TID_RESOURCE_MANAGER_STORAGE_TOTAL = "resource-manager-storage-total";
/** Resource Manager Storage tab: Scan status (data-state=scanning|complete|cancelled|failed|idle) */
export const TID_RESOURCE_MANAGER_STORAGE_STATUS = "resource-manager-storage-status";
/** Resource Manager Storage tab: Rescan button */
export const TID_RESOURCE_MANAGER_STORAGE_RESCAN = "resource-manager-storage-rescan";
/** Resource Manager Storage tab: Disk card (suffix=volumeKey index) */
export const TID_RESOURCE_MANAGER_STORAGE_DISK_CARD = "resource-manager-storage-disk-card";
/** Resource Manager Storage tab: Root directory card (suffix=rootId) */
export const TID_RESOURCE_MANAGER_STORAGE_ROOT = "resource-manager-storage-root";
/** Resource Manager Storage tab: Category row (suffix=categoryId) */
export const TID_RESOURCE_MANAGER_STORAGE_CATEGORY_ROW = "resource-manager-storage-category-row";
/** Resource Manager Storage tab: Category size (suffix=categoryId) */
export const TID_RESOURCE_MANAGER_STORAGE_CATEGORY_SIZE = "resource-manager-storage-category-size";
/** Resource Manager Storage tab: Clean category button (suffix=categoryId) */
export const TID_RESOURCE_MANAGER_STORAGE_CATEGORY_CLEAN =
  "resource-manager-storage-category-clean";
/** Resource Manager Storage tab: Category detail view */
export const TID_RESOURCE_MANAGER_STORAGE_DETAIL = "resource-manager-storage-detail";
/** Resource Manager Storage tab: Detail view back button */
export const TID_RESOURCE_MANAGER_STORAGE_DETAIL_BACK = "resource-manager-storage-detail-back";
/** Resource Manager Storage tab: Detail entry */
export const TID_RESOURCE_MANAGER_STORAGE_DETAIL_ENTRY = "resource-manager-storage-detail-entry";
/** Resource Manager Storage tab: Clean confirmation dialog */
export const TID_RESOURCE_MANAGER_STORAGE_CONFIRM_DIALOG =
  "resource-manager-storage-confirm-dialog";
/** Resource Manager Storage tab: Clean confirmation accept button */
export const TID_RESOURCE_MANAGER_STORAGE_CONFIRM_ACCEPT =
  "resource-manager-storage-confirm-accept";
/** Resource Manager Storage tab: Clean confirmation cancel button */
export const TID_RESOURCE_MANAGER_STORAGE_CONFIRM_CANCEL =
  "resource-manager-storage-confirm-cancel";
/** Resource Manager Storage tab: "Clean up…" (cleanup preview) button */
export const TID_RESOURCE_MANAGER_STORAGE_CLEANUP_OPEN = "resource-manager-storage-cleanup-open";
/** Resource Manager Storage tab: cleanup preview dialog */
export const TID_RESOURCE_MANAGER_STORAGE_CLEANUP_DIALOG = "resource-manager-storage-cleanup-dialog";
/** Resource Manager Storage tab: cleanup preview group row (suffix: group id) */
export const TID_RESOURCE_MANAGER_STORAGE_CLEANUP_GROUP = "resource-manager-storage-cleanup-group";
/** Resource Manager Storage tab: confirm cleanup button */
export const TID_RESOURCE_MANAGER_STORAGE_CLEANUP_CONFIRM = "resource-manager-storage-cleanup-confirm";
/** Resource Manager Storage tab: cancel running cleanup button */
export const TID_RESOURCE_MANAGER_STORAGE_CLEANUP_CANCEL = "resource-manager-storage-cleanup-cancel";
/** Settings → Data & storage: review storage cleanup button */
export const TID_SETTINGS_DATA_STORAGE_CLEANUP = "settings-data-storage-cleanup";
/** Memory Set the total switch in the module */
export const TID_SETTINGS_MEMORY_SWITCH = "settings-memory-switch";
/** Memory Set up the Module Update button */
export const TID_SETTINGS_MEMORY_REFRESH = "settings-memory-refresh";
/** Memory Workspace Scope The menu trigger */
export const TID_SETTINGS_MEMORY_SCOPE_TRIGGER = "settings-memory-scope-trigger";
/** Memory Workspace Scope The symbol */
export const TID_SETTINGS_MEMORY_SCOPE_ICON = "settings-memory-scope-icon";
/** Memory current Workspace Number of documents */
export const TID_SETTINGS_MEMORY_COUNT = "settings-memory-count";
/** Memory File Name Search Input Box */
export const TID_SETTINGS_MEMORY_SEARCH_INPUT = "settings-memory-search-input";
/** Memory File name search the empty button */
export const TID_SETTINGS_MEMORY_SEARCH_CLEAR = "settings-memory-search-clear";
/** Memory Project File List Return to Project List button */
export const TID_SETTINGS_MEMORY_BACK_PROJECTS = "settings-memory-back-projects";
/** Memory Back the file list button */
export const TID_SETTINGS_MEMORY_BACK_MEMORIES = "settings-memory-back-memories";
/** Memory workspace The dynamic (the dynamic) workspace id) */
export const TID_SETTINGS_MEMORY_WORKSPACE = "settings-memory-workspace";

/** Memory Files (Dynamic Backpack as File Name) */
export const TID_SETTINGS_MEMORY_FILE = "settings-memory-file";
/** Memory File type icons (Dynamic backmark as file name) */
export const TID_SETTINGS_MEMORY_FILE_ICON = "settings-memory-file-icon";
/** Memory File Name (Dynamic Backpacking as File Name) */
export const TID_SETTINGS_MEMORY_FILE_NAME = "settings-memory-file-name";
/** Memory File Update Time (Dynamic Backup to File Name) */
export const TID_SETTINGS_MEMORY_FILE_UPDATED_AT = "settings-memory-file-updated-at";
/** Memory File Editor button group (Dynamic Backpack as File Name) */
export const TID_SETTINGS_MEMORY_FILE_EDITOR_ACTIONS = "settings-memory-file-editor-actions";
/** Memory The original Markdown Preview */
export const TID_SETTINGS_MEMORY_PREVIEW = "settings-memory-preview";
/** In the ordinary setting AskUserQuestion Automatic continuation of switching */
export const TID_SETTINGS_ASK_USER_QUESTION_AUTO_RESOLUTION_SWITCH =
  "settings-ask-user-question-auto-resolution-switch";
/** user/workspace MCP List line (Dynamic post-list line) MCP runtime The Name) */
export const TID_MCP_SERVER_ROW = "mcp-server-row";
/** Additional MCP List line (Dynamic post-list line) MCP runtime The Name) */
export const TID_PLUGIN_MCP_SERVER_ROW = "plugin-mcp-server-row";
/** MCP OAuth Authorize the button (Dynamic backboard) MCP runtime The Name) */
export const TID_MCP_OPEN_AUTHORIZATION_BUTTON = "mcp-open-authorization-button";
/** Sub-intelligence list line (Dynamic backdrop is the sub-intelligence name) */
export const TID_SUBAGENT_ROW = "subagent-row";
/** Inbound sub-intelligence model select controls (dynamic sub-intelligent name) */
export const TID_SUBAGENT_BUILT_IN_MODEL_TRIGGER = "subagent-built-in-model-trigger";
/** Set page using the top statistics tab (The dynamic afterward usage tab id) */
export const TID_SETTINGS_USAGE_TAB = "settings-usage-tab";
/** Side bar as the rest of the menu sub menu entrance */
export const TID_SIDEBAR_USAGE_REMAINING_TRIGGER = "sidebar-usage-remaining-trigger";
/** Side bar like menu using statistical entrance */

// Model Provider Settings
/** Add the top button of the model supplier */
export const TID_MODEL_PROVIDER_ADD_PROVIDER_BUTTON = "model-provider-add-provider-button";
/** Model Suppliers Template Choose a page */
export const TID_MODEL_PROVIDER_TEMPLATE_PICKER = "model-provider-template-picker";
/** Model Suppliers Template Options (Dynamic Position) templateId, custom It is pure customization) */
export const TID_MODEL_PROVIDER_TEMPLATE_ITEM = "model-provider-template-item";
/** Model Suppliers Template Select the page to return to the current Provider The detailed button */
export const TID_MODEL_PROVIDER_TEMPLATE_BACK_BUTTON = "model-provider-template-back-button";
/** The model provider’s left side navigation item (dynamic rear tracks) provider node key) */
export const TID_MODEL_PROVIDER_NAV_ITEM = "model-provider-nav-item";
/** Model Supplier Connection Mode Downloader */
export const TID_MODEL_PROVIDER_CONNECTION_MODE_TRIGGER = "model-provider-connection-mode-trigger";
/** The page is already available Start Plan The number of fast entrance. */
/** Model Supplier Connection Method (Dynamic Backpacking Method for Connection) key) */
export const TID_MODEL_PROVIDER_CONNECTION_MODE_ITEM = "model-provider-connection-mode-item";
/** Model Supplier Details API Key The entrance box */
export const TID_MODEL_PROVIDER_API_KEY_INPUT = "model-provider-api-key-input";
/** Model Supplier Name Edit button */
export const TID_MODEL_PROVIDER_NAME_EDIT_BUTTON = "model-provider-name-edit-button";
/** Model Supplier Name Edit Input Box */
export const TID_MODEL_PROVIDER_NAME_INPUT = "model-provider-name-input";
/** Model Suppliers Base URL The entrance box */
export const TID_MODEL_PROVIDER_BASE_URL_INPUT = "model-provider-base-url-input";
/** Model Suppliers API Form of trigger */
export const TID_MODEL_PROVIDER_API_FORMAT_TRIGGER = "model-provider-api-format-trigger";
/** Model Suppliers API The dynamic form (the dynamic form) API The format) */
export const TID_MODEL_PROVIDER_API_FORMAT_ITEM = "model-provider-api-format-item";
/** Model Supplier Model Input Box (Dynamic Backmark for Model Line Number) */
export const TID_MODEL_PROVIDER_MODEL_INPUT = "model-provider-model-input";
/** Model Supplier Model Remove button (Dynamic backmark for model line number) */
export const TID_MODEL_PROVIDER_MODEL_DELETE_BUTTON = "model-provider-model-delete-button";
/** Model Supplier adds the model button */
export const TID_MODEL_PROVIDER_ADD_MODEL_BUTTON = "model-provider-add-model-button";
export const TID_MODEL_PROVIDER_FETCH_MODELS_BUTTON = "model-provider-fetch-models-button";
export const TID_MODEL_PROVIDER_DETECT_RUNTIMES_BUTTON = "model-provider-detect-runtimes-button";

// Chat Toolbar
/** Chat toolbar model select the button */
export const TID_CHAT_MODEL_SELECT_TRIGGER = "chat-model-select-trigger";
/** Chat Toolbar Model Supplier Group (Dynamic Backpacked) provider group key) */
export const TID_CHAT_MODEL_SELECT_GROUP = "chat-model-select-group";
/** Chatting toolbar model select items (dynamic backpack for model) value) */
export const TID_CHAT_MODEL_SELECT_ITEM = "chat-model-select-item";
/** Chat Toolbar Thinking Deep Choice Button */
export const TID_CHAT_THOUGHT_LEVEL_SELECT_TRIGGER = "chat-thought-level-select-trigger";
/** Chat toolbar Thinking Deep Selection (Dynamic Backpack for Thinking Deep) value) */
export const TID_CHAT_THOUGHT_LEVEL_SELECT_ITEM = "chat-thought-level-select-item";
/** Select the button for the chat toolbar mode ( v4 switchCollaborationMode e2e The point) */
export const TID_CHAT_MODE_SELECT_TRIGGER = "chat-mode-select-trigger";
/** Chatting toolbar mode select items (dynamic backpack for mode value) */
export const TID_CHAT_MODE_SELECT_ITEM = "chat-mode-select-item";
/** Chat toolbar context Use the button */
export const TID_CHAT_CONTEXT_USAGE_TRIGGER = "chat-context-usage-trigger";
export const TID_CHAT_CONTEXT_USAGE_AUTO_COMPACT = "chat-context-usage-auto-compact";
/** Context meter of a read-only (subagent) session pane. */
export const TID_SESSION_CONTEXT_METER_STRIP = "session-context-meter-strip";
/** Thinking block overlap trigger button */
export const TID_CHAT_REASONING_TRIGGER = "chat-reasoning-trigger";
/** Thinking about the container */
export const TID_CHAT_REASONING_CONTENT = "chat-reasoning-content";

// Workspace
/** The main content area header */
export const TID_WORKSPACE_HEADER = "workspace-header";
/** Workspace Title */
export const TID_WORKSPACE_TITLE = "workspace-title";
/** Workspace Path */
export const TID_WORKSPACE_PATH = "workspace-path";
/** workspace Header More menu buttons */
export const TID_WORKSPACE_MORE_BUTTON = "workspace-more-button";
/** The upper right corner of the questionnaire helps the menu to trigger the button */
export const TID_WORKSPACE_HELP_MENU_TRIGGER = "workspace-help-menu-trigger";
/** The `Resource Manager` item in the help menu (desktop only) */
export const TID_WORKSPACE_HELP_MENU_RESOURCE_MANAGER = "workspace-help-menu-resource-manager";
/** Sidebar Opens workspace file tree button (Dynamic suffix as workspacePath) */
export const TID_WORKSPACE_FILE_TREE_BUTTON = "workspace-file-tree-button";
/** Workspace File Tree Panel */
export const TID_WORKSPACE_FILE_TREE_PANEL = "workspace-file-tree-panel";
/** Workspace File Tree Refresher Button */
export const TID_WORKSPACE_FILE_TREE_REFRESH_BUTTON = "workspace-file-tree-refresh-button";
/** Workspace File Tree Entry (Dynamic Suffix to Absolute Path of File) */
export const TID_WORKSPACE_FILE_TREE_ROW = "workspace-file-tree-row";
// SSH The wrong tip
/** SSH Connecting errors */
export const TID_SSH_ERROR = "ssh-error";
/** SSH Connecting Success Tips */
export const TID_SSH_SUCCESS = "ssh-success";

// V4 session pane (protocol-v4 Cut; positioning of the contract belt paneId Dimensions: with session Two of pane time to paneId Difference between the latter)
/** v4 session pane Containers (Dynamic Backpacking) paneId) */
export const TID_V4_SESSION_PANE = "v4-session-pane";
/** v4 News time line container */
export const TID_V4_TIMELINE = "v4-timeline";
/** v4 Time line is empty */
export const TID_V4_TIMELINE_EMPTY = "v4-timeline-empty";
/** v4 The dynamic line (the dynamic line) rowId) */
export const TID_V4_ROW = "v4-row";
/** v4 workspace Hook review banner */
export const TID_V4_WORKSPACE_HOOK_PENDING_BANNER = "v4-workspace-hook-pending-banner";
/** v4 workspace Hook "Review" button */
export const TID_V4_WORKSPACE_HOOK_PENDING_REVIEW = "v4-workspace-hook-pending-review";
/** v4 workspace Hook "Dismiss" button */
export const TID_V4_WORKSPACE_HOOK_PENDING_DISMISS = "v4-workspace-hook-pending-dismiss";
/** Agent runtime crash-loop stop banner (specs/process-lifecycle.md) */
export const TID_V4_AGENT_RUNTIME_START_BLOCKED_BANNER = "v4-agent-runtime-start-blocked-banner";
/** "Try again" button of the agent runtime crash-loop stop banner */
export const TID_V4_AGENT_RUNTIME_START_BLOCKED_RETRY = "v4-agent-runtime-start-blocked-retry";
/** v4 composer container */
export const TID_V4_COMPOSER = "v4-composer";
/** v4 composer Text entry */
export const TID_V4_COMPOSER_INPUT = "v4-composer-input";
/** v4 composer Current session backstage task entry */
export const TID_V4_COMPOSER_BACKGROUND_WORK_TRIGGER = "v4-composer-background-work-trigger";
/** v4 composer Send the button */
export const TID_V4_COMPOSER_SEND = "v4-composer-send";
/** v4 Suspension team line sending confirmation: Clean the team line and send */
export const TID_V4_COMPOSER_CLEAR_QUEUE_SEND = "v4-composer-clear-queue-send";
/** v4 Suspension team line send confirmation: retain team line and send */
export const TID_V4_COMPOSER_KEEP_QUEUE_SEND = "v4-composer-keep-queue-send";
/** v4 Suspension team line sends confirmation window */
export const TID_V4_PAUSED_QUEUE_SEND_DIALOG = "v4-paused-queue-send-dialog";
/** V4 composer Additional chip (Dynamics is an attachment id) */
export const TID_V4_ATTACHMENT = "v4-attachment";
/** V4 composer Advancement of the attachment upload (Dynamic backboard as attachment) id) */
export const TID_V4_ATTACHMENT_UPLOAD_PROGRESS = "v4-attachment-upload-progress";
/** V4 composer Additional upload heavy test (Dynamic backboard as additional id) */
export const TID_V4_ATTACHMENT_UPLOAD_RETRY = "v4-attachment-upload-retry";
/** v4 stop The button */
export const TID_V4_STOP = "v4-stop";
/** v4 assistant to fork The button (Dynamic Backup) rowId) */
export const TID_V4_FORK = "v4-fork";
export const TID_V4_EDIT_ASSISTANT = "v4-edit-assistant";
/** v4 assistant to retry The button (Dynamic Backup) rowId) */
export const TID_V4_RETRY = "v4-retry";
/** v4 assistant The button is dynamic rowId) */
export const TID_V4_FEEDBACK_LIKE = "v4-feedback-like";
/** v4 assistant Click the button (Dynamic backing) rowId) */
export const TID_V4_FEEDBACK_DISLIKE = "v4-feedback-dislike";
/** v4 turn Hook Detailed button (Dynamic Backup) product turnId) */
export const TID_V4_HOOK_DETAILS_TRIGGER = "v4-hook-details-trigger";
/** v4 turn Hook Details Popover (The dynamic afterward product turnId) */
export const TID_V4_HOOK_DETAILS_CONTENT = "v4-hook-details-content";
/** v4 user to edit The button (Dynamic Backup) rowId) */
export const TID_V4_EDIT = "v4-edit";
/** v4 user query Edit the entrance box (Dynamic back-to-face rowId) */
export const TID_V4_EDIT_INPUT = "v4-edit-input";
/** v4 user query Edit the button (Dynamic Backup) rowId) */
export const TID_V4_EDIT_SUBMIT = "v4-edit-submit";
/** v4 user query Edit the cancellation button (Dynamic backdrop) rowId) */
export const TID_V4_EDIT_CANCEL = "v4-edit-cancel";
/** v4 user query Edit the attachment to remove the button (Dynamic Backup) rowId-index) */
export const TID_V4_EDIT_ATTACHMENT_REMOVE = "v4-edit-attachment-remove";
export const TID_V4_EDIT_REWIND_WORKSPACE = "v4-edit-rewind-workspace";
/** v4 edit Document Conflict Window */
export const TID_V4_EDIT_WORKSPACE_CONFLICT_DIALOG = "v4-edit-workspace-conflict-dialog";
/** v4 edit Post-conflict downgrade of documents to only crop dialogue */
export const TID_V4_EDIT_WORKSPACE_CONFLICT_CONVERSATION_ONLY =
  "v4-edit-workspace-conflict-conversation-only";
/** v4 queue Panel container */
export const TID_V4_QUEUE = "v4-queue";
/** v4 Causes for the suspension/Restore the tip */
export const TID_V4_QUEUE_PAUSED_BANNER = "v4-queue-paused-banner";
/** v4 Stop the line continues the automatic consumption button */
export const TID_V4_QUEUE_RESUME = "v4-queue-resume";
/** v4 queue In line editing entrance box (Dynamic back-to-line queueItemId) */
/** v4 queue The dynamic (the dynamic) queueItemId) */
export const TID_V4_QUEUE_ITEM = "v4-queue-item";
/** v4 queue Remove the button (Dynamic Backup) queueItemId) */
export const TID_V4_QUEUE_ITEM_DELETE = "v4-queue-item-delete";
/** v4 queue The Edit button (Dynamic Backup) queueItemId) */
export const TID_V4_QUEUE_ITEM_EDIT = "v4-queue-item-edit";
/** v4 queue Subject to send the button immediately (Dynamic backpack) queueItemId) */
export const TID_V4_QUEUE_ITEM_SEND_NOW = "v4-queue-item-send-now";
/** v4 queue The button is dynamic queueItemId) */
export const TID_V4_QUEUE_ITEM_UP = "v4-queue-item-up";
/** v4 Control of entrance: queue autoDrain Open the button ( setAutoDrain the order) */
export const TID_V4_AUTODRAIN_TOGGLE = "v4-autodrain-toggle";
/** v4 Control of entrance: followup The router mode switch button ( setFollowupMode the order) */
export const TID_V4_FOLLOWUP_TOGGLE = "v4-followup-toggle";
/** v4 Session title display ( meta.title, The empty point shows the position) */
export const TID_V4_SESSION_TITLE = "v4-session-title";
/** v4 The name of the session is re-named in the input box ( renameSession the order) */
export const TID_V4_RENAME_INPUT = "v4-rename-input";
/** v4 session rename the submission button ( renameSession the order) */
export const TID_V4_RENAME_SUBMIT = "v4-rename-submit";
/** v4 goal The extent ( objective + status, sendGoalCommand/resumeGoal The Effect Projects) */
export const TID_V4_GOAL_BANNER = "v4-goal-banner";
/** v4 Session Remove button ( deleteSession Remove the order; Remove it draft) */
export const TID_V4_DELETE_SESSION = "v4-delete-session";
/** v4 The work panel ( backgroundWorks The project) */
export const TID_V4_BACKGROUND_WORKS = "v4-background-works";
/** v4 Background work (Dynamic Background work) workId) */
export const TID_V4_BACKGROUND_WORK_ITEM = "v4-background-work-item";
/** v4 Remove the button ( cancelBackgroundWork Command; dynamic follow-up workId) */
export const TID_V4_BACKGROUND_WORK_CANCEL = "v4-background-work-cancel";
/** v4 Model configuration shows ( data-provider/data-model/data-thought, switchModelConfig The Effect Projects) */
export const TID_V4_MODEL_CONFIG = "v4-model-config";
// v4-model-provider-input / v4-model-model-input / v4-model-thought-input /
// v4-model-apply (the model config form) has been dismissed — models are switched
// from the composer tool line via TID_CHAT_MODEL_SELECT_* / TID_CHAT_THOUGHT_LEVEL_SELECT_*.
/** v4 Subscribe failure reboot button */
export const TID_V4_RETRY_SUBSCRIBE = "v4-retry-subscribe";
/** v4 userInput Interactive window container */
export const TID_V4_USER_INPUT_DIALOG = "v4-user-input-dialog";
/** v4 userInput Option button (Dynamic back-to-back optionId) */
export const TID_V4_USER_INPUT_OPTION = "v4-user-input-option";
/** v4 userInput Free text entry */
export const TID_V4_USER_INPUT_TEXT = "v4-user-input-text";
/** v4 timeline `Return to bottom` button (disables bottom following after appearing; virtual scrolling rotates) */
export const TID_V4_TIMELINE_BOTTOM = "v4-timeline-bottom";
/** v4 pane The Outdoor ( Layout/Focus Packaging layer, dynamic backpacking paneId; data-focused Sign the focus pane, The Screen) */
export const TID_V4_PANE_SHELL = "v4-pane-shell";
/** v4 Split pane right button (pane header) */
export const TID_V4_SPLIT_OPEN = "v4-split-open";
/** v4 Split pane down button (pane header) */
export const TID_V4_SPLIT_DOWN = "v4-split-down";
/** v4 Split pane down across the full workspace width (specs/desktop-windows.md) */
export const TID_V4_SPLIT_DOWN_FULL = "v4-split-down-full";
/** v4 Toggle an open bottom pane between pane-local and full width */
export const TID_V4_SPLIT_SPAN_TOGGLE = "v4-split-span-toggle";
/** v4 Chat layout menu item for the same bottom-pane span toggle (unique: the pane-header button keeps TID_V4_SPLIT_SPAN_TOGGLE) */
export const TID_V4_SPLIT_SPAN_MENU_TOGGLE = "v4-split-span-menu-toggle";
/** v4 Chat layout menu item: maximize the focused pane / restore the split layout */
export const TID_V4_SPLIT_MAXIMIZE_TOGGLE = "v4-split-maximize-toggle";
/** v4 Close split pane button (pane header) */
export const TID_V4_SPLIT_CLOSE = "v4-split-close";
/** v4 Closing the distinction ( pointer to drive the freezing; data-split-id Sign of Division Node) */
export const TID_V4_SPLIT_DIVIDER = "v4-split-divider";
/** v4 pane header of workspace The Label (Trans workspace pane Showing the affiliation) */
export const TID_V4_PANE_WORKSPACE_BADGE = "v4-pane-workspace-badge";
/** Sidebar session context menu `Open in partition` (desktop shell only) */
export const TID_V4_TASK_OPEN_IN_SPLIT = "v4-task-open-in-split";
/** v4 timeline button `Last earlier` (Travel page; the first line of the window does not appear when the first line is full) */
export const TID_V4_TIMELINE_LOAD_OLDER = "v4-timeline-load-older";
/** v4 Dialogue round global navigation rail (The wide screen 2+ can navigate turn when it appears) */
export const TID_V4_TURN_NAVIGATOR = "v4-turn-navigator";
/** v4 Dialogue round navigation item (dynamic backdrop render unit key) */
export const TID_V4_TURN_NAVIGATOR_ITEM = "v4-turn-navigator-item";
/** v4 Dialogue round navigation HoverCard Preview (Dynamic Afterview) render unit key) */
export const TID_V4_TURN_NAVIGATOR_TOOLTIP = "v4-turn-navigator-tooltip";
/** v4 subagent The dynamic line (the dynamic line) rowId; There is childSessionId It can be a bit) */
export const TID_V4_SUBAGENT_TOGGLE = "v4-subagent-toggle";
/** v4 subagent Down minis the timeline container (dynamic backdrop for childSessionId) */
export const TID_V4_SUBAGENT_DRILLDOWN = "v4-subagent-drilldown";
/** @deprecated subagent details moved to right side tabs; keep constant for backwards compatibility */
export const TID_V4_SUBAGENT_OPEN_SPLIT = "v4-subagent-open-split";
export const TID_V4_SUBAGENT_OPEN_SIDE_PANE = "v4-subagent-open-side-pane";
/** v4 userInput Line attachment list (Dynamic post-signed rowId) */
export const TID_V4_ROW_ATTACHMENTS = "v4-row-attachments";

// Plugin The shop
/** Plugin Set the page to enter the plug-in store (the store is WorkspaceShell Main view, not set page divisions) */
export const TID_PLUGIN_STORE_BROWSE = "plugin-store-browse";

// Automations / timely task
export const TID_AUTOMATIONS_OPEN = "automations-open";
export const TID_AUTOMATIONS_LIST = "automations-list";
/** time time / List of time-free shared state screening capsules (all) / in the middle / Completed / The Failure) */
export const TID_AUTOMATIONS_STATUS_FILTER = "automations-status-filter";
export const TID_AUTOMATION_CREATE_MENU = "automation-create-menu";
export const TID_AUTOMATION_CREATE_MANUALLY = "automation-create-manually";
export const TID_AUTOMATION_CARD = "automation-card";
/** Off-peak card footnote: the bound session title, created within the session. */
export const TID_AUTOMATION_CARD_MENU = "automation-card-menu";
export const TID_AUTOMATION_ACTION_TOGGLE = "automation-action-toggle";
export const TID_AUTOMATION_ACTION_DELETE = "automation-action-delete";
export const TID_AUTOMATION_FORM_TITLE = "automation-form-title";
export const TID_AUTOMATION_FORM_PROMPT = "automation-form-prompt";
export const TID_AUTOMATION_FORM_SUBMIT = "automation-form-submit";
export const TID_AUTOMATION_RUN_NOW = "automation-run-now";
export const TID_AUTOMATION_EDIT_BACK = "automation-edit-back";
// The Modification builder / Customized Repeat / The Monthly Selector ( e2e Stability of the point)
export const TID_AUTOMATION_FREQUENCY_SELECT = "automation-frequency-select";
export const TID_AUTOMATION_FREQUENCY_OPTION = "automation-frequency-option";
export const TID_AUTOMATION_CUSTOM_UNIT_SELECT = "automation-custom-unit-select";
export const TID_AUTOMATION_CUSTOM_UNIT_OPTION = "automation-custom-unit-option";
export const TID_AUTOMATION_CUSTOM_INTERVAL_SELECT = "automation-custom-interval-select";
export const TID_AUTOMATION_CUSTOM_INTERVAL_INCREMENT = "automation-custom-interval-increment";
export const TID_AUTOMATION_CUSTOM_INTERVAL_DECREMENT = "automation-custom-interval-decrement";
export const TID_AUTOMATION_CUSTOM_INTERVAL_OPTION = "automation-custom-interval-option";
export const TID_AUTOMATION_CUSTOM_REPEAT_EDIT = "automation-custom-repeat-edit";
export const TID_AUTOMATION_CUSTOM_CONFIRM = "automation-custom-confirm";
export const TID_AUTOMATION_YEAR_MONTHDAY = "automation-year-monthday";
export const TID_AUTOMATION_YEAR_MONTH_OPTION = "automation-year-month-option";
export const TID_AUTOMATION_YEAR_DAY_OPTION = "automation-year-day-option";
export const TID_AUTOMATION_SCHEDULE_PREVIEW = "automation-schedule-preview";
export const TID_AUTOMATION_SCHEDULE_ADD = "automation-schedule-add";
export const TID_AUTOMATION_SCHEDULE_DELETE = "automation-schedule-delete";
export const TID_CRON_CREATE_CARD = "cron-create-card";
export const TID_CRON_CREATE_OPEN = "cron-create-open";
export const TID_CONFIRM_DIALOG_CONFIRM = "confirm-dialog-confirm";

/** For dynamic elements testid, as file-tree-item-/home/user */
export function testId(base: string, suffix: string): string {
  return `${base}-${suffix}`;
}

/** Conversation export dialog (specs/conversation-export.md) */
export const TID_CONVERSATION_EXPORT_DIALOG = "conversation-export-dialog";
/** Conversation export dialog: Save… */
export const TID_CONVERSATION_EXPORT_SAVE = "conversation-export-save";
/** Task menu: Copy as Markdown */
export const TID_TASK_MENU_COPY_MARKDOWN = "task-menu-copy-markdown";
/** Task menu: Export… */
export const TID_TASK_MENU_EXPORT = "task-menu-export";
/** Temporary chat banner (specs/temporary-chat.md) */
export const TID_TEMPORARY_CHAT_BANNER = "temporary-chat-banner";
/** Temporary chat banner: Discard… */
export const TID_TEMPORARY_CHAT_DISCARD = "temporary-chat-discard";
/** Settings → Personalization (specs/personalization.md) */
export const TID_SETTINGS_PERSONALIZATION_ABOUT = "settings-personalization-about";
export const TID_SETTINGS_PERSONALIZATION_STYLE = "settings-personalization-style";
export const TID_SETTINGS_PERSONALIZATION_CUSTOM = "settings-personalization-custom";
export const TID_SETTINGS_PERSONALIZATION_SAVE = "settings-personalization-save";
/** Settings → Subagents: Allow dynamic workflows (specs/dynamic-workflows.md) */
export const TID_SETTINGS_DYNAMIC_WORKFLOWS_SWITCH = "settings-dynamic-workflows-switch";
/** Composer notice when /workflow is sent with a Compact model (specs/dynamic-workflows.md) */
export const TID_WORKFLOW_PROMPT_SIZE_NOTICE = "workflow-prompt-size-notice";
export const TID_WORKFLOW_PROMPT_SIZE_USE_FULL = "workflow-prompt-size-use-full";
export const TID_WORKFLOW_PROMPT_SIZE_DISMISS = "workflow-prompt-size-dismiss";
