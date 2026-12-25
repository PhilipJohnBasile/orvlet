/** English strings for browser profiles and the user's Chrome (specs/browser-use.md). */
const browserProfileMessages: Record<string, string> = {
  "settings.browser.profiles.section": "Browser profiles",
  "settings.browser.profiles.sharedTitle": "Use shared profile in this project",
  "settings.browser.profiles.sharedDescription":
    "Each task normally gets its own private browser profile, so one task's cookies and sign-ins are invisible to other tasks. Turn this on to let new agent tabs in this project use your shared browser profile and its sign-ins. Applies to tabs opened afterwards.",
  "settings.browser.profiles.sharedProject": "Project: {project}",
  "settings.browser.profiles.saveFailed": "The setting couldn't be saved.",
  "settings.browser.chrome.section": "Your Chrome",
  "settings.browser.chrome.title": "Use my Chrome",
  "settings.browser.chrome.description":
    "Lets the agent open and operate tabs in a Chrome you run, connected over the DevTools protocol on this computer. The agent only uses tabs it opens there, and every step still needs your approval.",
  "settings.browser.chrome.status": "Connection",
  "settings.browser.chrome.connected": "Connected to Chrome on port {port}.",
  "settings.browser.chrome.connectedLaunched":
    "Connected to the Chrome Orvlet started on port {port}, with Orvlet's own profile.",
  "settings.browser.chrome.connectedExtension":
    "Connected to your everyday Chrome profile through the Orvlet Browser Use extension.",
  "settings.browser.chrome.connecting": "Connecting…",
  "settings.browser.chrome.disconnected": "Not connected.",
  "settings.browser.chrome.failed": "Not connected: {error}",
  "settings.browser.chrome.launch": "Launch Chrome for Orvlet",
  "settings.browser.chrome.launchHint":
    "Starts your installed Chrome with a separate profile in {folder}, never your everyday profile. Sign in there to the sites you want the agent to use.",
  "settings.browser.chrome.sitesTitle": "Sites the agent may use",
  "settings.browser.chrome.sitesDescription":
    "The agent can open or act in a site in this Chrome only after you allow that exact site here. Orvlet never reads saved passwords.",
  "settings.browser.chrome.sitesNone": "No sites allowed yet.",
  "settings.browser.chrome.identity": "Browser identity: {id} (the same profile on every launch).",
  "settings.browser.chrome.siteLabel": "Site to allow",
  "settings.browser.chrome.siteGrant": "Allow site",
  "settings.browser.chrome.siteRevoke": "Revoke",
  "settings.browser.chrome.notFound": "No installed Google Chrome or Chromium was found.",
  "settings.browser.chrome.disconnect": "Disconnect",
  "settings.browser.chrome.connectTitle": "Connect to a running Chrome",
  "settings.browser.chrome.connectDescription":
    "Quit Chrome, start it from Terminal with a debugging port and a separate profile folder, then connect to that port. For example:",
  "settings.browser.chrome.portLabel": "Debugging port",
  "settings.browser.chrome.connect": "Connect…",
  "settings.browser.chrome.confirmTitle": "Let the agent use this Chrome?",
  "settings.browser.chrome.confirmDescription":
    "Orvlet will connect to the Chrome on port {port}. If that Chrome uses a profile you are signed in to, tasks can act as you on those sites: post, buy or change account settings, subject to your approvals. Orvlet never reads saved passwords, and it only uses tabs it opens. You can disconnect at any time.",
  "settings.browser.chrome.confirmAction": "Connect",
  "settings.browser.chrome.extensionTitle": "Use my everyday Chrome profile",
  "settings.browser.chrome.extensionDescription":
    "The extension's debugger permission lets Orvlet act in new tabs as your signed-in profile. Each action still uses Orvlet's normal approvals. The extension does not enumerate or control tabs you opened yourself.",
  "settings.browser.chrome.extensionSteps":
    "In Chrome, open chrome://extensions, turn on Developer mode, choose Load unpacked, and select {folder}. Then open the extension popup, paste this one-time code, and choose Connect. It expires after two minutes.",
  "settings.browser.chrome.extensionPair": "Set up extension",
  "settings.browser.chrome.cancelPairing": "Cancel pairing",
  "settings.browser.chrome.pairingCode": "One-time Chrome extension pairing code",
  "browser.userChrome.indicator": "Agent can use your Chrome",
  "browser.userChrome.indicatorDescription":
    "Orvlet is connected to your Chrome on port {port}. Tasks can open and operate tabs there with your approval.",
  "browser.userChrome.disconnect": "Disconnect",
  // Opening links from conversations (specs/browser-use.md).
  "settings.browser.linkRouting.section": "Links",
  "settings.browser.linkRouting.title": "Open web links in",
  "settings.browser.linkRouting.description":
    "Where links in conversations and tool results open. Local addresses such as localhost always open in the built-in browser. With the built-in browser, Orvlet asks once per site and can remember your choice. ⌘-click always uses your default browser.",
  "settings.browser.linkRouting.system": "Default browser",
  "settings.browser.linkRouting.builtIn": "Built-in browser",
  "settings.browser.linkRouting.remembered": "Remembered sites",
  "settings.browser.linkRouting.rememberedDescription":
    "Links to these sites open without asking. Forget a site to be asked again.",
  "settings.browser.linkRouting.choiceBuiltIn": "Built-in browser",
  "settings.browser.linkRouting.choiceSystem": "Default browser",
  "settings.browser.linkRouting.forget": "Forget",
  "settings.browser.linkRouting.forgetHost": "Forget {host}",
  "settings.browser.linkRouting.saveFailed": "The setting couldn't be saved.",
  "browser.linkRouting.confirmTitle": "Open {host} in the built-in browser?",
  "browser.linkRouting.confirmDescription":
    "Your own tabs in the built-in browser share one profile with your sign-ins there. Agents use that profile only in projects where you turned on the shared profile; otherwise each task has its own.",
  "browser.linkRouting.openBuiltIn": "Open in built-in browser",
  "browser.linkRouting.openDefault": "Open in default browser",
  "browser.linkRouting.remember": "Remember for {host}",
  // Site permissions and downloads (specs/browser-use.md).
  "settings.browser.sitePermissions.section": "Site permissions",
  "settings.browser.sitePermissions.title": "Permissions for sites you open",
  "settings.browser.sitePermissions.description":
    "Allow or block what a site may use in your own built-in browser tabs. Sites without a setting may only write to the clipboard and go fullscreen. Agent tabs always use these defaults. The first time an allowed site uses the camera, microphone or location, macOS asks you for Orvlet's access.",
  "settings.browser.sitePermissions.siteLabel": "Site",
  "settings.browser.sitePermissions.add": "Add site",
  "settings.browser.sitePermissions.default": "Default",
  "settings.browser.sitePermissions.allow": "Allow",
  "settings.browser.sitePermissions.block": "Block",
  "settings.browser.sitePermissions.saveFailed": "The setting couldn't be saved.",
  "settings.browser.sitePermissions.permission.clipboard-read": "Read the clipboard",
  "settings.browser.sitePermissions.permission.clipboard-sanitized-write": "Write to the clipboard",
  "settings.browser.sitePermissions.permission.fullscreen": "Fullscreen",
  "settings.browser.sitePermissions.permission.pointerLock": "Lock the pointer",
  "settings.browser.sitePermissions.permission.keyboardLock": "Lock the keyboard",
  "settings.browser.sitePermissions.permission.media": "Camera and microphone",
  "settings.browser.sitePermissions.permission.geolocation": "Location",
  "settings.browser.downloads.section": "Downloads",
  "settings.browser.downloads.title": "Download history",
  "settings.browser.downloads.description":
    "Files downloaded in the built-in browser, newest first. Removing an entry or clearing the history never deletes the file.",
  "settings.browser.downloads.clear": "Clear history",
  "settings.browser.downloads.empty": "No downloads yet.",
  "settings.browser.downloads.reveal": "Show in Finder",
  "settings.browser.downloads.remove": "Remove",
  "settings.browser.downloads.missing": "The file is no longer there.",
  "settings.browser.downloads.fromAgent": "from an agent tab",
  "settings.browser.downloads.state.progressing": "Downloading",
  "settings.browser.downloads.state.completed": "Completed",
  "settings.browser.downloads.state.cancelled": "Cancelled",
  "settings.browser.downloads.state.interrupted": "Interrupted",
  "chat.composer.captureScreenRegion": "Capture screen region",
  // Browser pane menu toggles (specs/browser-pane-refresh-2026-10.md, rows 1897 and 1820).
  "browser.menu.keepCookies": "Keep cookies",
  "browser.menu.askVideo": "Ask about this video",
  "browser.video.added": "The video's transcript is in the composer. Type your question and send it.",
  "browser.video.failed": "Could not read the video's captions: {message}",
  "browser.menu.autoVerify": "Auto-verify changes",
  "browser.menu.localServers": "Local servers",
  "browser.menu.localServers.script": "{name} (script)",
  "browser.menu.localServers.port": "localhost:{port} — {process}",
  "browser.menu.localServers.none": "No local servers started by this environment",
  "browser.menu.localServers.disabled": "Port discovery is turned off",
  "browser.menu.autoVerifyFile": "Turned off by auto_verify = false in .orvlet/environment.toml",
  // Browsing history (specs/browser-pane-refresh-2026-10.md, row 1800).
  "settings.browser.history.section": "History",
  "settings.browser.history.title": "Browsing history",
  "settings.browser.history.description":
    "Pages you opened in your own browser tabs. They are suggested in the address bar. Agent tabs and temporary sessions are never recorded.",
  "settings.browser.history.search": "Search history",
  "settings.browser.history.empty": "No history yet.",
  "settings.browser.history.noMatch": "No page matches.",
  "settings.browser.history.remove": "Remove",
  "settings.browser.history.clearLabel": "Clear history",
  "settings.browser.history.range.hour": "Last hour",
  "settings.browser.history.range.day": "Last 24 hours",
  "settings.browser.history.range.week": "Last 7 days",
  "settings.browser.history.range.month": "Last 30 days",
  "settings.browser.history.range.all": "All time",
  // Browser memory (specs/browser-memory.md).
  "browserMemory.title": "Browser memory",
  "browserMemory.description":
    "Remembers the title, address and a short excerpt of pages you open in the built-in browser on the sites below, so the agent can find them later with your approval. Agent tabs, temporary chats and other sites are never remembered. Nothing leaves this computer.",
  "browserMemory.statusOn": "On: {pages} pages remembered from {sites} visible sites.",
  "browserMemory.statusOff": "Off. Nothing is remembered and the agent cannot search it.",
  "browserMemory.retention": "Keep pages for (days)",
  "browserMemory.addSite": "Remember a site",
  "browserMemory.addSiteDescription": "Only sites in this list are remembered and shown to the agent.",
  "browserMemory.add": "Add",
  "browserMemory.siteDescription": "{pages} pages remembered",
  "browserMemory.siteVisible": "Remember and show {site}",
  "browserMemory.deleteSite": "Delete site pages",
  "browserMemory.pages": "Remembered pages",
  "browserMemory.pagesDescription": "Delete a page, or everything. Clearing all browsing data deletes these too.",
  "browserMemory.clearAll": "Delete all",
  "browserMemory.delete": "Delete",
  "browserMemory.saveFailed": "The setting couldn't be saved.",
  "browserMemory.deleteFailed": "Browser memory couldn't be deleted. Try again.",
  "browserMemory.invalidSite": "Enter a web address or site name, for example docs.example.com.",
  // Browser profile import sources, Full Disk Access guidance & Windows limits (specs/browser-use.md, row 3215).
  "settings.browser.import.sourceLabel": "Source browser",
  "settings.browser.import.source.chromium": "Chrome / Chromium",
  "settings.browser.import.source.safari": "Safari",
  "settings.browser.import.source.firefox": "Firefox",
  "settings.browser.import.fullDiskAccessHint":
    "macOS protects {browser} cookies with Full Disk Access. Allow Orvlet in System Settings → Privacy & Security → Full Disk Access before importing.",
  "settings.browser.import.openFullDiskAccess": "Open System Settings",
  "settings.browser.import.fullDiskAccessRequired":
    "macOS blocked access to {browser} cookies. Allow Orvlet in System Settings → Privacy & Security → Full Disk Access, then try again.",
  "settings.browser.import.fullDiskAccessRequiredGeneric":
    "macOS blocked access to browser cookies. Allow Orvlet in System Settings → Privacy & Security → Full Disk Access, then try again.",
  "settings.browser.import.platformNote":
    "Partitioned cookies are skipped automatically. On Windows, browser cookie import is unavailable because active cookie databases are file-locked and Chromium cookies use Windows App-Bound Encryption / DPAPI.",
  "settings.browser.import.windowsLimitation":
    "Windows limitation: browser cookie import is unavailable on Windows because active cookie databases are file-locked and Chromium cookies use Windows App-Bound Encryption / DPAPI.",
  "settings.browser.import.windowsUnsupported":
    "Browser cookie import is not supported on Windows because active cookie databases are locked and Chromium cookies use Windows App-Bound Encryption.",
  "settings.browser.import.safariNotFound":
    "No Safari cookie store (Cookies.binarycookies) was found.",
  "settings.browser.import.safariNotSupported":
    "Safari cookie import is only supported on macOS.",
  "settings.browser.import.firefoxNotFound":
    "No Firefox profile with cookies.sqlite was found. Open Firefox first and try again.",
  "settings.browser.import.firefoxAmbiguous":
    "Multiple Firefox profiles were found, and the active profile could not be determined.",
  "settings.browser.import.firefoxLocked":
    "The Firefox cookie database is locked. Close Firefox and try again.",
  "settings.browser.import.notSupported":
    "Browser cookie import is not supported on this platform.",
  "settings.browser.import.successCookiesOnly": "Imported {cookies} cookies from {browser}.",
  "settings.browser.import.partitionedSkippedSuffix": " ({partitionedSkipped} partitioned cookies skipped.)",
};

export default browserProfileMessages;
