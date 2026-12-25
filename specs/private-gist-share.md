# Private gist share (`/share`)

Specified in `specs/publishing.md`: `/share` opens the Publish dialog for the current conversation;
with a gist destination the redacted conversation goes to a secret gist under the user's own GitHub
account (GitHub CLI or the token saved in Orvlet, `specs/github.md`) and the dialog returns the
gist link. Revoke deletes the gist.
