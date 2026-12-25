/**
 * The program that runs INSIDE the class 2 sandbox (specs/cross-editor-executable-translation.md,
 * "Supported `vscode` API subset"). It is plain CommonJS with no dependencies, kept as text so
 * the Local Host can write it next to the run without a bundler step, and it is never evaluated
 * by Orvlet itself. It maps `require("vscode")` to a small API subset, speaks JSON-RPC 2.0 (one
 * JSON object per line) on stdin/stdout, and treats every effect as a request the Local Host
 * validates. It is a convenience layer, not the boundary: the Seatbelt profile is.
 *
 * Authoring rule: the source must not contain a backtick or a dollar-brace sequence (it is a
 * String.raw template). Use \x60 inside regular expressions instead of a backtick.
 */
import { FOREIGN_EXTENSION_SHIM_API_SOURCE } from "./foreign-extension-vscode-shim-api.js";

const SHIM_VALUES_SOURCE = String.raw`'use strict';
const Module = require('module');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const util = require('util');

const rawWrite = process.stdout.write.bind(process.stdout);
const MAX_NOTIFICATIONS = 200;
let notificationCount = 0;
function send(message) { rawWrite(JSON.stringify(message) + '\n'); }
function notify(method, params) {
  if (notificationCount >= MAX_NOTIFICATIONS) return;
  notificationCount += 1;
  send({ jsonrpc: '2.0', method: method, params: params });
}
function format(args) {
  return args.map(function (value) {
    if (typeof value === 'string') return value;
    try { return util.inspect(value, { depth: 3 }); } catch (error) { return String(value); }
  }).join(' ');
}
function errorText(error) {
  if (error && typeof error.message === 'string') return error.message;
  return String(error);
}
['log', 'info', 'warn', 'error', 'debug', 'trace'].forEach(function (level) {
  console[level] = function () { notify('console/log', { level: level, text: format(Array.prototype.slice.call(arguments)) }); };
});
process.stdout.write = function (chunk) { notify('console/log', { level: 'stdout', text: String(chunk) }); return true; };
process.stderr.write = function (chunk) { notify('console/log', { level: 'stderr', text: String(chunk) }); return true; };
process.on('unhandledRejection', function (reason) { notify('console/log', { level: 'error', text: 'Unhandled rejection: ' + errorText(reason) }); });
process.on('uncaughtException', function (error) { notify('console/log', { level: 'error', text: 'Uncaught exception: ' + errorText(error) }); });

function unsupported(name, detail) {
  notify('api/unsupported', { name: name, detail: detail || (name + " is not available in Orvlet's sandboxed VS Code API subset.") });
}
function unavailableError(name) {
  unsupported(name);
  return new Error(name + " is not available in Orvlet's sandboxed VS Code API subset");
}
function guard(prefix, target) {
  return new Proxy(target, {
    get: function (object, key) {
      if (typeof key === 'symbol' || key in object) return object[key];
      if (key === 'then' || key === '__esModule' || key === 'default' || key === 'toJSON') return undefined;
      throw unavailableError(prefix + '.' + String(key));
    },
  });
}

// ── Values ────────────────────────────────────────────────────────────────────────────────
class Position {
  constructor(line, character) {
    if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) throw new Error('Illegal argument: line and character must be non-negative integers');
    this._line = line; this._character = character;
  }
  get line() { return this._line; }
  get character() { return this._character; }
  isBefore(other) { return this._line < other.line || (this._line === other.line && this._character < other.character); }
  isBeforeOrEqual(other) { return this.isBefore(other) || this.isEqual(other); }
  isAfter(other) { return !this.isBeforeOrEqual(other); }
  isAfterOrEqual(other) { return !this.isBefore(other); }
  isEqual(other) { return this._line === other.line && this._character === other.character; }
  compareTo(other) { return this.isBefore(other) ? -1 : this.isAfter(other) ? 1 : 0; }
  translate(a, b) {
    let lineDelta = 0; let characterDelta = 0;
    if (a && typeof a === 'object') { lineDelta = a.lineDelta || 0; characterDelta = a.characterDelta || 0; }
    else { lineDelta = a || 0; characterDelta = b || 0; }
    return new Position(this._line + lineDelta, this._character + characterDelta);
  }
  with(a, b) {
    let line = this._line; let character = this._character;
    if (a && typeof a === 'object') { if (a.line !== undefined) line = a.line; if (a.character !== undefined) character = a.character; }
    else { if (a !== undefined) line = a; if (b !== undefined) character = b; }
    return new Position(line, character);
  }
  toJSON() { return { line: this._line, character: this._character }; }
}
function toPosition(value) {
  if (value instanceof Position) return value;
  if (value && Number.isInteger(value.line) && Number.isInteger(value.character)) return new Position(value.line, value.character);
  throw new Error('Illegal argument: not a position');
}
class Range {
  constructor(a, b, c, d) {
    let start; let end;
    if (typeof a === 'number') { start = new Position(a, b); end = new Position(c, d); }
    else { start = toPosition(a); end = toPosition(b); }
    if (end.isBefore(start)) { const swap = start; start = end; end = swap; }
    this._start = start; this._end = end;
  }
  get start() { return this._start; }
  get end() { return this._end; }
  get isEmpty() { return this._start.isEqual(this._end); }
  get isSingleLine() { return this._start.line === this._end.line; }
  contains(value) {
    if (value instanceof Range) return this.contains(value.start) && this.contains(value.end);
    const position = toPosition(value);
    return !position.isBefore(this._start) && !this._end.isBefore(position);
  }
  isEqual(other) { return this._start.isEqual(other.start) && this._end.isEqual(other.end); }
  intersection(other) {
    const start = this._start.isAfter(other.start) ? this._start : other.start;
    const end = this._end.isBefore(other.end) ? this._end : other.end;
    return start.isAfter(end) ? undefined : new Range(start, end);
  }
  union(other) {
    return new Range(this._start.isBefore(other.start) ? this._start : other.start, this._end.isAfter(other.end) ? this._end : other.end);
  }
  with(a, b) {
    let start = this._start; let end = this._end;
    if (a && typeof a === 'object' && !(a instanceof Position)) { if (a.start) start = a.start; if (a.end) end = a.end; }
    else { if (a) start = a; if (b) end = b; }
    return new Range(start, end);
  }
  toJSON() { return { start: this._start.toJSON(), end: this._end.toJSON() }; }
}
class Selection extends Range {
  constructor(a, b, c, d) {
    let anchor; let active;
    if (typeof a === 'number') { anchor = new Position(a, b); active = new Position(c, d); }
    else { anchor = toPosition(a); active = toPosition(b); }
    super(anchor, active);
    this._anchor = anchor; this._active = active;
  }
  get anchor() { return this._anchor; }
  get active() { return this._active; }
  get isReversed() { return this._anchor.isAfter(this._active); }
  toJSON() { return { anchor: this._anchor.toJSON(), active: this._active.toJSON() }; }
}
function toRange(value) {
  if (value instanceof Range) return value;
  if (value instanceof Position) return new Range(value, value);
  if (value && value.start && value.end) return new Range(toPosition(value.start), toPosition(value.end));
  throw new Error('Illegal argument: not a range');
}
function toSelection(value) {
  if (value instanceof Selection) return value;
  if (value && value.anchor && value.active) return new Selection(toPosition(value.anchor), toPosition(value.active));
  if (value instanceof Range) return new Selection(value.start, value.end);
  throw new Error('Illegal argument: not a selection');
}
class Disposable {
  constructor(callOnDispose) { this._callOnDispose = callOnDispose; }
  static from() {
    const items = Array.prototype.slice.call(arguments);
    return new Disposable(function () { items.forEach(function (item) { if (item && typeof item.dispose === 'function') item.dispose(); }); });
  }
  dispose() { if (typeof this._callOnDispose === 'function') { const call = this._callOnDispose; this._callOnDispose = undefined; call(); } }
}
class EventEmitter {
  constructor() {
    const listeners = new Set();
    this._listeners = listeners;
    this.event = function (listener, thisArgs, disposables) {
      const entry = { listener: listener, thisArgs: thisArgs };
      listeners.add(entry);
      const disposable = new Disposable(function () { listeners.delete(entry); });
      if (Array.isArray(disposables)) disposables.push(disposable);
      return disposable;
    };
  }
  fire(data) { this._listeners.forEach(function (entry) { try { entry.listener.call(entry.thisArgs, data); } catch (error) { notify('console/log', { level: 'error', text: errorText(error) }); } }); }
  dispose() { this._listeners.clear(); }
}
const neverEvent = function (listener, thisArgs, disposables) {
  const disposable = new Disposable(function () {});
  if (Array.isArray(disposables)) disposables.push(disposable);
  return disposable;
};
class CancellationTokenSource {
  constructor() { this.token = { isCancellationRequested: false, onCancellationRequested: neverEvent }; }
  cancel() { this.token.isCancellationRequested = true; }
  dispose() {}
}
class Uri {
  constructor(scheme, authority, uriPath, query, fragment) {
    this.scheme = scheme || 'file'; this.authority = authority || ''; this.path = uriPath || '/'; this.query = query || ''; this.fragment = fragment || '';
  }
  static file(fsPath) { return new Uri('file', '', String(fsPath)); }
  static parse(value) {
    const match = /^([A-Za-z][A-Za-z0-9+.-]*):(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/.exec(String(value));
    if (!match) throw new Error('Illegal argument: not a URI');
    return new Uri(match[1], match[2], decodeURIComponent(match[3] || '/'), match[4], match[5]);
  }
  static joinPath(base) { return base.with({ path: path.posix.join.apply(null, [base.path].concat(Array.prototype.slice.call(arguments, 1))) }); }
  get fsPath() { return this.path; }
  with(change) {
    return new Uri(change.scheme !== undefined ? change.scheme : this.scheme, change.authority !== undefined ? change.authority : this.authority,
      change.path !== undefined ? change.path : this.path, change.query !== undefined ? change.query : this.query, change.fragment !== undefined ? change.fragment : this.fragment);
  }
  toString() { return this.scheme + '://' + this.authority + encodeURI(this.path) + (this.query ? '?' + this.query : '') + (this.fragment ? '#' + this.fragment : ''); }
  toJSON() { return { scheme: this.scheme, authority: this.authority, path: this.path, query: this.query, fragment: this.fragment }; }
}
class TextEdit {
  constructor(range, newText) { this.range = toRange(range); this.newText = String(newText); }
  static replace(range, newText) { return new TextEdit(range, newText); }
  static insert(position, newText) { return new TextEdit(new Range(toPosition(position), toPosition(position)), newText); }
  static delete(range) { return new TextEdit(range, ''); }
}
class WorkspaceEdit {
  constructor() { this._edits = []; }
  get size() { return new Set(this._edits.map(function (edit) { return edit.uri; })).size; }
  replace(uri, range, newText) { this._edits.push({ uri: String(uri), range: toRange(range), text: String(newText) }); }
  insert(uri, position, newText) { const at = toPosition(position); this._edits.push({ uri: String(uri), range: new Range(at, at), text: String(newText) }); }
  delete(uri, range) { this._edits.push({ uri: String(uri), range: toRange(range), text: '' }); }
  set(uri, edits) { const self = this; (edits || []).forEach(function (edit) { self._edits.push({ uri: String(uri), range: toRange(edit.range), text: String(edit.newText) }); }); }
  has(uri) { return this._edits.some(function (edit) { return edit.uri === String(uri); }); }
  entries() { return []; }
  createFile() { throw unavailableError('WorkspaceEdit.createFile'); }
  deleteFile() { throw unavailableError('WorkspaceEdit.deleteFile'); }
  renameFile() { throw unavailableError('WorkspaceEdit.renameFile'); }
}

// ── The run's one document and editor ─────────────────────────────────────────────────────
const DEFAULT_WORD = /(-?\d*\.\d\w*)|([^\x60~!@#$%^&*()\-=+[{\]}\\|;:'",.<>/?\s]+)/g;
function lineStarts(text) {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) if (text.charCodeAt(index) === 10) starts.push(index + 1);
  return starts;
}
function sha256(text) { return crypto.createHash('sha256').update(text, 'utf8').digest('hex'); }

const state = { document: undefined, editor: undefined, batches: [] };
const pending = new Set();
function track(promise) {
  pending.add(promise);
  promise.then(function () { pending.delete(promise); }, function () { pending.delete(promise); });
  return promise;
}

function createDocument(init) {
  let text = init.text;
  let version = 1;
  const uri = Uri.parse(init.uri);
  function starts() { return lineStarts(text); }
  function lineLength(line) {
    const s = starts();
    const start = s[line];
    let end = line + 1 < s.length ? s[line + 1] - 1 : text.length;
    if (end > start && line + 1 < s.length && text.charCodeAt(end - 1) === 13) end -= 1;
    return end - start;
  }
  function lineText(line) { const s = starts(); return text.slice(s[line], s[line] + lineLength(line)); }
  const document = {
    get uri() { return uri; },
    get fileName() { return init.fileName; },
    get isUntitled() { return false; },
    get languageId() { return init.languageId; },
    get version() { return version; },
    get isDirty() { return version > 1; },
    get isClosed() { return false; },
    get eol() { return text.indexOf('\r\n') >= 0 ? 2 : 1; },
    get lineCount() { return starts().length; },
    save: function () { return Promise.resolve(false); },
    getText: function (range) {
      if (!range) return text;
      const valid = document.validateRange(toRange(range));
      return text.slice(document.offsetAt(valid.start), document.offsetAt(valid.end));
    },
    lineAt: function (value) {
      const line = typeof value === 'number' ? value : toPosition(value).line;
      if (!Number.isInteger(line) || line < 0 || line >= starts().length) throw new Error('Illegal value for line');
      const content = lineText(line);
      const isLast = line === starts().length - 1;
      return {
        lineNumber: line,
        text: content,
        range: new Range(line, 0, line, content.length),
        rangeIncludingLineBreak: isLast ? new Range(line, 0, line, content.length) : new Range(line, 0, line + 1, 0),
        firstNonWhitespaceCharacterIndex: /^\s*/.exec(content)[0].length,
        isEmptyOrWhitespace: /^\s*$/.test(content),
      };
    },
    offsetAt: function (position) { const valid = document.validatePosition(toPosition(position)); return starts()[valid.line] + valid.character; },
    positionAt: function (offset) {
      const clamped = Math.max(0, Math.min(Math.floor(Number(offset) || 0), text.length));
      const s = starts();
      let low = 0; let high = s.length - 1;
      while (low < high) { const middle = (low + high + 1) >> 1; if (s[middle] <= clamped) low = middle; else high = middle - 1; }
      return new Position(low, Math.min(clamped - s[low], lineLength(low)));
    },
    validatePosition: function (position) {
      const s = starts();
      if (position.line < 0) return new Position(0, 0);
      if (position.line >= s.length) return new Position(s.length - 1, lineLength(s.length - 1));
      return new Position(position.line, Math.max(0, Math.min(position.character, lineLength(position.line))));
    },
    validateRange: function (range) { return new Range(document.validatePosition(range.start), document.validatePosition(range.end)); },
    getWordRangeAtPosition: function (position, regex) {
      const valid = document.validatePosition(toPosition(position));
      const content = lineText(valid.line);
      const pattern = regex ? new RegExp(regex.source, regex.flags.indexOf('g') >= 0 ? regex.flags : regex.flags + 'g') : new RegExp(DEFAULT_WORD.source, 'g');
      let match;
      while ((match = pattern.exec(content))) {
        const start = match.index; const end = start + match[0].length;
        if (match[0].length === 0) { pattern.lastIndex += 1; continue; }
        if (start <= valid.character && valid.character <= end) return new Range(valid.line, start, valid.line, end);
        if (start > valid.character) break;
      }
      return undefined;
    },
  };
  function applyBatch(edits) {
    const resolved = edits.map(function (edit, order) {
      const range = document.validateRange(edit.range);
      return { start: document.offsetAt(range.start), end: document.offsetAt(range.end), text: edit.text, order: order, range: range };
    });
    resolved.sort(function (a, b) { return a.start - b.start || a.end - b.end || a.order - b.order; });
    for (let index = 1; index < resolved.length; index += 1) {
      if (resolved[index].start < resolved[index - 1].end) throw new Error('Overlapping ranges are not allowed!');
    }
    let output = ''; let cursor = 0;
    resolved.forEach(function (edit) { output += text.slice(cursor, edit.start) + edit.text; cursor = edit.end; });
    text = output + text.slice(cursor);
    version += 1;
    state.batches.push(resolved.sort(function (a, b) { return a.order - b.order; }).map(function (edit) { return { range: edit.range.toJSON(), text: edit.text }; }));
  }
  return { document: document, applyBatch: applyBatch, text: function () { return text; } };
}

function createEditor(model, selections) {
  let current = selections.length ? selections : [new Selection(0, 0, 0, 0)];
  function builderFor(ops) {
    let closed = false;
    function push(range, value) { if (closed) throw new Error('Edit is only valid while callback runs'); ops.push({ range: toRange(range), text: String(value) }); }
    return {
      replace: function (location, value) { push(location, value); },
      insert: function (position, value) { const at = toPosition(position); push(new Range(at, at), value); },
      delete: function (location) { push(location, ''); },
      setEndOfLine: function () { throw unavailableError('TextEditorEdit.setEndOfLine'); },
      close: function () { closed = true; },
    };
  }
  const editor = {
    get document() { return model.document; },
    get selection() { return current[0]; },
    set selection(value) { current = [toSelection(value)]; },
    get selections() { return current.slice(); },
    set selections(value) { if (!Array.isArray(value) || value.length === 0) throw new Error('Illegal argument: selections'); current = value.map(toSelection); },
    get visibleRanges() { return [new Range(0, 0, model.document.lineCount - 1, 0)]; },
    options: { tabSize: 4, insertSpaces: true, cursorStyle: 1, lineNumbers: 1 },
    viewColumn: 1,
    edit: function (callback) {
      const ops = [];
      const builder = builderFor(ops);
      try { callback(builder); } catch (error) { return track(Promise.reject(error)); } finally { builder.close(); }
      try { model.applyBatch(ops); } catch (error) { return track(Promise.reject(error)); }
      return track(Promise.resolve(true));
    },
    insertSnippet: function () { unsupported('TextEditor.insertSnippet'); return Promise.resolve(false); },
    setDecorations: function () {},
    revealRange: function () {},
    show: function () {},
    hide: function () {},
    _builderFor: builderFor,
  };
  return editor;
}
`;

/** The whole shim program: values, the document model, then the vscode namespace and JSON-RPC. */
export const FOREIGN_EXTENSION_SHIM_SOURCE = SHIM_VALUES_SOURCE + FOREIGN_EXTENSION_SHIM_API_SOURCE;
