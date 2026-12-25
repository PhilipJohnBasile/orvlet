"use strict";
// Original Orvlet test fixture (MIT). Uses only the row 1611 sandboxed VS Code API subset.
const vscode = require("vscode");
const { EOL } = require("os");

function activate(context) {
  const output = vscode.window.createOutputChannel("Text Tools");
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10);
  context.subscriptions.push(output, status);

  context.subscriptions.push(
    vscode.commands.registerCommand("textTools.reverseLines", async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const document = editor.document;
      const lines = [];
      for (let line = 0; line < document.lineCount; line += 1) lines.push(document.lineAt(line).text);
      const trailing = lines.length > 1 && lines[lines.length - 1] === "";
      const body = trailing ? lines.slice(0, -1) : lines;
      const reversed = body.reverse().join("\n") + (trailing ? "\n" : "");
      const whole = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
      await editor.edit((builder) => builder.replace(whole, reversed));
      output.appendLine(`Reversed ${body.length} lines of ${document.languageId} (EOL ${JSON.stringify(EOL)})`);
      status.text = `Reversed ${body.length}`;
      status.show();
      vscode.window.showInformationMessage(`Text Tools reversed ${body.length} lines.`);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerTextEditorCommand("textTools.wrapSelection", (editor, edit) => {
      const wrap = vscode.workspace.getConfiguration("textTools").get("wrapWith", "__");
      for (const selection of editor.selections) {
        edit.insert(selection.start, wrap);
        edit.insert(selection.end, wrap);
      }
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("textTools.ask", async () => {
      const pick = await vscode.window.showQuickPick(["upper", "lower"]);
      vscode.window.showWarningMessage(pick === undefined ? "No mode was picked." : `Picked ${pick}`);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("textTools.languages", () => {
      vscode.languages.registerHoverProvider("plaintext", { provideHover: () => undefined });
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("textTools.otherFile", async () => {
      const edit = new vscode.WorkspaceEdit();
      edit.insert(vscode.Uri.file("/etc/hosts"), new vscode.Position(0, 0), "# changed\n");
      const applied = await vscode.workspace.applyEdit(edit);
      output.appendLine(`applyEdit on another file returned ${applied}`);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("textTools.overlap", async () => {
      const editor = vscode.window.activeTextEditor;
      await editor.edit((builder) => {
        builder.replace(new vscode.Range(0, 0, 0, 3), "A");
        builder.replace(new vscode.Range(0, 1, 0, 4), "B");
      });
    }),
  );
}

exports.activate = activate;
exports.deactivate = function deactivate() {};
