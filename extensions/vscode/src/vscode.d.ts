// The part of the VS Code extension API this extension uses (`@types/vscode` is not a dependency of
// this repository). The names and shapes follow the public API of VS Code 1.85; at run time the
// module is provided by VS Code itself and is never bundled.
declare module "vscode" {
  export interface Disposable {
    dispose(): unknown;
  }
  export type Event<T> = (listener: (event: T) => unknown) => Disposable;

  export interface Uri {
    readonly scheme: string;
    readonly path: string;
    readonly fsPath: string;
    toString(): string;
  }
  export const Uri: {
    parse(value: string): Uri;
    from(components: { scheme: string; path?: string; query?: string }): Uri;
  };
  export interface TextDocumentContentProvider {
    provideTextDocumentContent(uri: Uri): string;
  }

  export class Position {
    constructor(line: number, character: number);
    readonly line: number;
    readonly character: number;
  }
  export class Range {
    constructor(start: Position, end: Position);
    readonly start: Position;
    readonly end: Position;
  }
  export interface Selection extends Range {
    readonly isEmpty: boolean;
  }

  export interface Command {
    title: string;
    command: string;
    arguments?: unknown[];
  }
  export class CodeLens {
    constructor(range: Range, command?: Command);
    readonly range: Range;
    readonly command?: Command;
  }
  export interface CodeLensProvider {
    provideCodeLenses(document: TextDocument): readonly CodeLens[];
    onDidChangeCodeLenses?: Event<void>;
  }
  export interface DocumentFilter {
    scheme?: string;
    language?: string;
  }

  export interface TextDocument {
    readonly uri: Uri;
    readonly languageId: string;
    readonly isUntitled: boolean;
    getText(range?: Range): string;
  }
  export interface TextEditor {
    readonly document: TextDocument;
    readonly selection: Selection;
  }
  export interface TextEditorSelectionChangeEvent {
    readonly textEditor: TextEditor;
  }

  export class TabInputText {
    readonly uri: Uri;
  }
  export interface Tab {
    readonly input: unknown;
  }
  export interface TabGroup {
    readonly tabs: readonly Tab[];
  }
  export interface TabGroups {
    readonly all: readonly TabGroup[];
    readonly onDidChangeTabs: Event<unknown>;
  }

  export interface WorkspaceFolder {
    readonly uri: Uri;
    readonly name: string;
  }
  export interface WorkspaceConfiguration {
    get<T>(section: string): T | undefined;
  }
  export interface ConfigurationChangeEvent {
    affectsConfiguration(section: string): boolean;
  }
  export interface TextDocumentChangeEvent {
    readonly document: TextDocument;
  }
  export interface Diagnostic {
    readonly severity: number;
    readonly message: string;
    readonly range: Range;
    readonly source?: string;
    readonly code?: unknown;
  }
  export interface DiagnosticChangeEvent {
    readonly uris: readonly Uri[];
  }
  export interface OpenTextDocumentOptions {
    content: string;
    language?: string;
  }
  export interface TextDocumentShowOptions {
    preview?: boolean;
  }

  export enum StatusBarAlignment {
    Left = 1,
    Right = 2,
  }
  export interface StatusBarItem extends Disposable {
    text: string;
    tooltip: string | undefined;
    command: string | undefined;
    show(): void;
  }

  export interface QuickPickItem {
    label: string;
    description?: string;
    detail?: string;
  }
  export interface QuickPickOptions {
    placeHolder?: string;
    ignoreFocusOut?: boolean;
  }
  export interface InputBoxOptions {
    prompt?: string;
    placeHolder?: string;
    ignoreFocusOut?: boolean;
    validateInput?(value: string): string | undefined;
  }

  export namespace window {
    export const activeTextEditor: TextEditor | undefined;
    export const tabGroups: TabGroups;
    export const onDidChangeActiveTextEditor: Event<TextEditor | undefined>;
    export const onDidChangeTextEditorSelection: Event<TextEditorSelectionChangeEvent>;
    export function createStatusBarItem(alignment?: StatusBarAlignment, priority?: number): StatusBarItem;
    export function showQuickPick<T extends QuickPickItem>(items: readonly T[], options?: QuickPickOptions): PromiseLike<T | undefined>;
    export function showInputBox(options?: InputBoxOptions): PromiseLike<string | undefined>;
    export function showInformationMessage(message: string, ...items: string[]): PromiseLike<string | undefined>;
    export function showErrorMessage(message: string, ...items: string[]): PromiseLike<string | undefined>;
    export function showTextDocument(document: TextDocument, options?: TextDocumentShowOptions): PromiseLike<TextEditor>;
  }

  export namespace workspace {
    export const isTrusted: boolean;
    export const onDidGrantWorkspaceTrust: Event<void>;
    export const onDidChangeConfiguration: Event<ConfigurationChangeEvent>;
    export const onDidChangeTextDocument: Event<TextDocumentChangeEvent>;
    export function openTextDocument(options: OpenTextDocumentOptions | Uri): PromiseLike<TextDocument>;
    export function registerTextDocumentContentProvider(scheme: string, provider: TextDocumentContentProvider): Disposable;
    export function getWorkspaceFolder(uri: Uri): WorkspaceFolder | undefined;
    export function getConfiguration(section?: string): WorkspaceConfiguration;
  }

  export namespace languages {
    export function registerCodeLensProvider(selector: DocumentFilter | string, provider: CodeLensProvider): Disposable;
    export const onDidChangeDiagnostics: Event<DiagnosticChangeEvent>;
    export function getDiagnostics(uri: Uri): readonly Diagnostic[];
    export function setTextDocumentLanguage(document: TextDocument, languageId: string): PromiseLike<TextDocument>;
  }

  export namespace commands {
    export function registerCommand(command: string, callback: (...args: unknown[]) => unknown): Disposable;
  }

  export namespace env {
    export const appName: string;
  }

  export interface Extension {
    readonly packageJSON: { version?: string };
  }
  export interface ExtensionContext {
    readonly subscriptions: Disposable[];
    readonly extension: Extension;
  }
}
