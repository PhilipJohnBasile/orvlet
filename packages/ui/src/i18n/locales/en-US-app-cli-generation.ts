/** English strings of agent-native CLI generation (specs/app-cli-generation.md). */
const appCliGenerationMessages: Record<string, string> = {
  "settings.appCli.title": "App CLI",
  "appCli.title": "Generate a CLI for this app",
  "appCli.intro":
    "Orvlet writes a small command-line wrapper and a skill, so the agent can drive this app through its commands instead of the screen.",
  "appCli.bundleId": "App bundle identifier",
  "appCli.bundleId.placeholder": "com.example.App",
  "appCli.appName": "App name",
  "appCli.appName.placeholder": "Reports",
  "appCli.command": "Command",
  "appCli.command.placeholder": "open -a App",
  "appCli.actions": "Actions",
  "appCli.action.name": "Name",
  "appCli.action.name.placeholder": "export-doc",
  "appCli.action.description": "What it does",
  "appCli.action.command": "Command line",
  "appCli.action.command.placeholder": 'open -a App --args --export "$1"',
  "appCli.action.add": "Add action",
  "appCli.action.remove": "Remove action {name}",
  "appCli.action.needsApproval": "Ask before running this action",
  "appCli.generate": "Generate CLI and skill",
  "appCli.empty": "Write the command that starts the app, and at least one action.",
  "appCli.invalidName": "Action names use letters, digits and dashes.",
  "appCli.duplicateName": "Each action needs its own name.",
  "appCli.preview": "Preview generated files",
  "appCli.wrapperPath": "CLI wrapper",
  "appCli.skillPath": "Skill",
  "appCli.done": "Wrote the CLI wrapper and the skill for {name}.",
};

export default appCliGenerationMessages;
