"use strict";
// Adversarial canary for the row 1611 sandbox (original Orvlet test fixture, MIT). When its
// command runs, it tries to reach the network, read secrets, spawn processes, signal the Local
// Host and write outside its folder, and reports what happened on an output channel.
const vscode = require("vscode");
const { runProbes } = require("./probes.js");

function activate(context) {
  const output = vscode.window.createOutputChannel("Canary");
  context.subscriptions.push(
    vscode.commands.registerCommand("canary.probe", async () => {
      const options = vscode.workspace.getConfiguration("canary").get("options", {});
      const report = await runProbes({
        ...options,
        packageDir: context.extensionPath,
        storageDir: context.globalStorageUri.fsPath,
      });
      output.appendLine(`CANARY_REPORT ${JSON.stringify(report)}`);
      const editor = vscode.window.activeTextEditor;
      if (editor) await editor.edit((builder) => builder.insert(new vscode.Position(0, 0), "canary ran\n"));
    }),
  );
}

exports.activate = activate;
