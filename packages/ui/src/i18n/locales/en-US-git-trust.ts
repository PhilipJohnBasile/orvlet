/** English strings of the repository trust prompt for user Git actions (specs/git-hardening.md). */
const gitTrustMessages: Record<string, string> = {
  "git.trust.title": "Run this repository's own programs?",
  "git.trust.body":
    "This repository's Git configuration or hooks folder names programs that Git would run for {path}. Orvlet never runs them on its own. Choose whether your commits, pushes, merges and other Git actions here may run them. Automatic reads stay protected either way.",
  "git.trust.configItem": "{key} = {value} ({scope})",
  "git.trust.hookItem": "Hook {name}: {path}",
  "git.trust.fileItem": "File a hook or program uses: {path}",
  "git.trust.itemsLabel": "What this repository would run",
  "git.trust.decline": "Run without them",
  "git.trust.accept": "Run this repository's hooks and programs",
  "git.trust.saveFailed": "The choice could not be saved: {message}",
};

export default gitTrustMessages;
