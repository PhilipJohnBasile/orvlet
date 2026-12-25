/**
 * Second half of the class 2 sandbox shim (see foreign-extension-vscode-shim.ts): the `vscode`
 * namespace subset, the `require("vscode")` mapping and the JSON-RPC loop. Same authoring rule:
 * no backtick and no dollar-brace sequence in the source.
 */
export const FOREIGN_EXTENSION_SHIM_API_SOURCE = String.raw`// ── The vscode namespace ──────────────────────────────────────────────────────────────────
const registered = new Map();
let configuration = {};
let statusBarId = 0;

function runRegistered(id, args) {
  const entry = registered.get(id);
  if (!entry) return undefined;
  if (entry.textEditor) {
    const editor = state.editor;
    if (!editor) return Promise.reject(new Error('No active text editor'));
    const ops = [];
    const builder = editor._builderFor(ops);
    let value;
    try { value = entry.callback.apply(entry.thisArg, [editor, builder].concat(args)); } finally { builder.close(); }
    if (ops.length) state.model.applyBatch(ops);
    return Promise.resolve(value);
  }
  return Promise.resolve(entry.callback.apply(entry.thisArg, args));
}

const commands = guard('commands', {
  registerCommand: function (id, callback, thisArg) {
    if (registered.has(id)) throw new Error('command \'' + id + '\' already exists');
    registered.set(id, { callback: callback, thisArg: thisArg, textEditor: false });
    return new Disposable(function () { registered.delete(id); });
  },
  registerTextEditorCommand: function (id, callback, thisArg) {
    if (registered.has(id)) throw new Error('command \'' + id + '\' already exists');
    registered.set(id, { callback: callback, thisArg: thisArg, textEditor: true });
    return new Disposable(function () { registered.delete(id); });
  },
  executeCommand: function (id) {
    const args = Array.prototype.slice.call(arguments, 1);
    if (registered.has(id)) return track(runRegistered(id, args));
    if (id === 'setContext') return Promise.resolve(undefined);
    unsupported('commands.executeCommand(' + String(id) + ')', 'Only the extension\'s own commands can be executed in Orvlet\'s sandbox; ' + String(id) + ' is not available.');
    return Promise.reject(new Error('command \'' + String(id) + '\' is not available in Orvlet\'s sandbox'));
  },
  getCommands: function () { return Promise.resolve(Array.from(registered.keys())); },
});

function message(level) {
  return function (text) { notify('window/showMessage', { level: level, text: String(text) }); return Promise.resolve(undefined); };
}
function outputChannel(name, options) {
  const channel = String(name);
  const append = function (value) { notify('output/append', { channel: channel, text: String(value) }); };
  const target = {
    name: channel,
    append: append,
    appendLine: function (value) { append(String(value) + '\n'); },
    replace: function (value) { append(String(value)); },
    clear: function () {}, show: function () {}, hide: function () {}, dispose: function () {},
  };
  if (options && options.log) {
    ['trace', 'debug', 'info', 'warn', 'error'].forEach(function (level) {
      target[level] = function () { append('[' + level + '] ' + format(Array.prototype.slice.call(arguments)) + '\n'); };
    });
    target.logLevel = 3; target.onDidChangeLogLevel = neverEvent;
  }
  return guard('OutputChannel', target);
}
function statusBarItem() {
  statusBarId += 1;
  const id = statusBarId;
  const item = { text: '', tooltip: undefined, command: undefined, visible: false };
  function push() { notify('statusBar/update', { id: id, text: String(item.text || ''), tooltip: item.tooltip === undefined ? undefined : String(item.tooltip), visible: item.visible }); }
  return {
    get id() { return 'orvlet-sandbox.' + id; },
    get text() { return item.text; }, set text(value) { item.text = value; if (item.visible) push(); },
    get tooltip() { return item.tooltip; }, set tooltip(value) { item.tooltip = value; if (item.visible) push(); },
    get command() { return item.command; }, set command(value) { item.command = value; },
    alignment: 1, priority: undefined, name: undefined, color: undefined, backgroundColor: undefined, accessibilityInformation: undefined,
    show: function () { item.visible = true; push(); },
    hide: function () { item.visible = false; push(); },
    dispose: function () { item.visible = false; push(); },
  };
}

const window = guard('window', {
  get activeTextEditor() { return state.editor; },
  get visibleTextEditors() { return state.editor ? [state.editor] : []; },
  state: { focused: true },
  showInformationMessage: message('info'),
  showWarningMessage: message('warning'),
  showErrorMessage: message('error'),
  showQuickPick: function () { unsupported('window.showQuickPick', 'Orvlet does not show pick lists for sandboxed extensions; the pick was cancelled.'); return Promise.resolve(undefined); },
  showInputBox: function () { unsupported('window.showInputBox', 'Orvlet does not show input boxes for sandboxed extensions; the input was cancelled.'); return Promise.resolve(undefined); },
  showTextDocument: function (document) {
    if (state.editor && (document === state.document || document === state.editor.document)) return Promise.resolve(state.editor);
    return Promise.reject(unavailableError('window.showTextDocument (another document)'));
  },
  createOutputChannel: outputChannel,
  createStatusBarItem: statusBarItem,
  setStatusBarMessage: function (text) {
    notify('statusBar/update', { id: 0, text: String(text), visible: true });
    return new Disposable(function () { notify('statusBar/update', { id: 0, text: '', visible: false }); });
  },
  withProgress: function (options, task) { return track(Promise.resolve(task({ report: function () {} }, new CancellationTokenSource().token))); },
  onDidChangeActiveTextEditor: neverEvent,
  onDidChangeVisibleTextEditors: neverEvent,
  onDidChangeTextEditorSelection: neverEvent,
  onDidChangeTextEditorVisibleRanges: neverEvent,
  onDidChangeTextEditorOptions: neverEvent,
  onDidChangeWindowState: neverEvent,
});

function configurationFor(section) {
  const prefix = section ? String(section) + '.' : '';
  const read = function (key) { const full = prefix + key; return Object.prototype.hasOwnProperty.call(configuration, full) ? { found: true, value: configuration[full] } : { found: false }; };
  const object = {
    get: function (key, defaultValue) { const found = read(key); return found.found ? found.value : defaultValue; },
    has: function (key) { return read(key).found; },
    inspect: function (key) { const found = read(key); return { key: prefix + key, defaultValue: found.found ? found.value : undefined }; },
    update: function () { unsupported('WorkspaceConfiguration.update', 'Changing settings is not available to sandboxed extensions.'); return Promise.reject(new Error('Changing settings is not available in Orvlet\'s sandbox')); },
  };
  Object.keys(configuration).forEach(function (full) {
    if (prefix && full.indexOf(prefix) !== 0) return;
    const rest = full.slice(prefix.length);
    if (rest && rest.indexOf('.') < 0 && !(rest in object)) object[rest] = configuration[full];
  });
  return object;
}

const workspace = guard('workspace', {
  getConfiguration: configurationFor,
  get textDocuments() { return state.document ? [state.document] : []; },
  workspaceFolders: undefined,
  rootPath: undefined,
  name: undefined,
  isTrusted: true,
  asRelativePath: function (value) { return typeof value === 'string' ? value : String(value && value.path); },
  applyEdit: function (edit) {
    const document = state.document;
    const edits = edit && Array.isArray(edit._edits) ? edit._edits : [];
    if (!document || edits.some(function (entry) { return entry.uri !== document.uri.toString(); })) {
      unsupported('workspace.applyEdit (another document)', 'Sandboxed extensions can edit only the document they were run on.');
      return Promise.resolve(false);
    }
    try { state.model.applyBatch(edits); } catch (error) { return Promise.reject(error); }
    return track(Promise.resolve(true));
  },
  onDidChangeConfiguration: neverEvent,
  onDidChangeTextDocument: neverEvent,
  onDidOpenTextDocument: neverEvent,
  onDidCloseTextDocument: neverEvent,
  onDidSaveTextDocument: neverEvent,
  onWillSaveTextDocument: neverEvent,
  onDidChangeWorkspaceFolders: neverEvent,
});

const env = guard('env', {
  appName: 'Orvlet (sandboxed VS Code API subset)', appRoot: '', appHost: 'desktop', language: 'en', machineId: 'orvlet-sandbox',
  sessionId: 'orvlet-sandbox', uriScheme: 'orvlet', shell: '', uiKind: 1, remoteName: undefined, isNewAppInstall: false, isTelemetryEnabled: false,
  onDidChangeTelemetryEnabled: neverEvent,
  clipboard: {
    readText: function () { unsupported('env.clipboard.readText'); return Promise.resolve(''); },
    writeText: function () { unsupported('env.clipboard.writeText'); return Promise.resolve(); },
  },
  openExternal: function () { unsupported('env.openExternal'); return Promise.resolve(false); },
});

const l10n = guard('l10n', {
  t: function (messageText) {
    const args = Array.prototype.slice.call(arguments, 1);
    const text = typeof messageText === 'object' && messageText ? String(messageText.message) : String(messageText);
    return text.replace(/\{(\d+)\}/g, function (all, index) { return args[index] === undefined ? all : String(args[index]); });
  },
  bundle: undefined,
  uri: undefined,
});

let selfExtension;
const extensions = guard('extensions', {
  getExtension: function (id) { return selfExtension && id === selfExtension.id ? selfExtension : undefined; },
  get all() { return selfExtension ? [selfExtension] : []; },
  onDidChange: neverEvent,
});

const vscode = guard('vscode', {
  version: '1.85.0',
  commands: commands, window: window, workspace: workspace, env: env, l10n: l10n, extensions: extensions,
  Position: Position, Range: Range, Selection: Selection, Disposable: Disposable, EventEmitter: EventEmitter, Uri: Uri,
  TextEdit: TextEdit, WorkspaceEdit: WorkspaceEdit, CancellationTokenSource: CancellationTokenSource,
  StatusBarAlignment: { Left: 1, Right: 2 },
  EndOfLine: { LF: 1, CRLF: 2 },
  ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
  ViewColumn: { Active: -1, Beside: -2, One: 1, Two: 2, Three: 3 },
  TextEditorRevealType: { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 },
  TextEditorSelectionChangeKind: { Keyboard: 1, Mouse: 2, Command: 3 },
  ProgressLocation: { SourceControl: 1, Window: 10, Notification: 15 },
  ExtensionMode: { Production: 1, Development: 2, Test: 3 },
  ExtensionKind: { UI: 1, Workspace: 2 },
  UIKind: { Desktop: 1, Web: 2 },
});

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') return vscode;
  return originalLoad.apply(this, arguments);
};

// ── JSON-RPC ──────────────────────────────────────────────────────────────────────────────
let extensionModule;
async function settle() {
  for (let round = 0; round < 50; round += 1) {
    await new Promise(function (resolve) { setImmediate(resolve); });
    if (pending.size > 0) { await Promise.allSettled(Array.from(pending)); continue; }
    await new Promise(function (resolve) { setTimeout(resolve, 0); });
    if (pending.size === 0) return;
  }
}

async function initialize(params) {
  configuration = params.configuration || {};
  const packageDir = params.packageDir;
  const storageDir = params.storageDir;
  const memento = function () {
    const values = new Map();
    return { get: function (key, fallback) { return values.has(key) ? values.get(key) : fallback; }, update: function (key, value) { values.set(key, value); return Promise.resolve(); }, keys: function () { return Array.from(values.keys()); }, setKeysForSync: function () {} };
  };
  selfExtension = { id: params.extensionId, extensionPath: packageDir, extensionUri: Uri.file(packageDir), isActive: true, packageJSON: {}, extensionKind: 2, exports: undefined };
  const context = guard('ExtensionContext', {
    subscriptions: [],
    extensionPath: packageDir, extensionUri: Uri.file(packageDir),
    globalStorageUri: Uri.file(storageDir), storageUri: Uri.file(storageDir), logUri: Uri.file(storageDir),
    globalStoragePath: storageDir, storagePath: storageDir, logPath: storageDir,
    globalState: memento(), workspaceState: memento(),
    extensionMode: 1, extension: selfExtension,
    asAbsolutePath: function (relative) { return path.join(packageDir, relative); },
  });
  extensionModule = require(path.join(packageDir, params.main));
  if (extensionModule && typeof extensionModule.activate === 'function') {
    const exported = await extensionModule.activate(context);
    selfExtension.exports = exported;
  }
  await settle();
  return { commands: Array.from(registered.keys()) };
}

async function executeCommand(params) {
  state.batches = [];
  state.model = createDocument(params.document);
  state.document = state.model.document;
  const selections = (params.selections || []).map(function (selection) { return new Selection(selection.anchor.line, selection.anchor.character, selection.active.line, selection.active.character); });
  state.editor = createEditor(state.model, selections);
  let ok = true; let error;
  if (!registered.has(params.command)) {
    ok = false; error = 'The extension did not register ' + params.command + ' when it activated.';
  } else {
    try { await runRegistered(params.command, []); await settle(); } catch (caught) { ok = false; error = errorText(caught); await settle(); }
  }
  return {
    ok: ok,
    error: error,
    editBatches: state.batches,
    selections: state.editor.selections.map(function (selection) { return selection.toJSON(); }),
    finalTextSha256: sha256(state.model.text()),
  };
}

const input = readline.createInterface({ input: process.stdin });
input.on('line', function (line) {
  let request;
  try { request = JSON.parse(line); } catch (error) { return; }
  if (!request || typeof request.id !== 'number') return;
  const handler = request.method === 'initialize' ? initialize : request.method === 'executeCommand' ? executeCommand : undefined;
  if (!handler) { send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Unknown method' } }); return; }
  Promise.resolve().then(function () { return handler(request.params || {}); }).then(
    function (result) { send({ jsonrpc: '2.0', id: request.id, result: result }); },
    function (caught) { send({ jsonrpc: '2.0', id: request.id, error: { code: 1, message: errorText(caught) } }); },
  );
});
input.on('close', function () { process.exit(0); });
`;
