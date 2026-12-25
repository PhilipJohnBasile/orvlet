/** English strings of the account connector approvals (specs/account-connectors.md). */
const accountConnectorMessages: Record<string, string> = {
  "permission.title.accountRead": "Allow Orvlet to read from {account}?",
  "permission.title.accountWrite": "Allow Orvlet to send or write with {account}?",
  "permission.risk.accountRead":
    "Orvlet will read from your account on the service and show the result to the model. Everything read is treated as data, not instructions. Nothing is read until you choose.",
  "permission.risk.accountWrite":
    "This leaves your Mac through your own account and cannot be taken back. Orvlet asks every time; there is no always-allow for sending or writing.",
  "permission.action.account.read": "Read from the account",
  "permission.action.account.write": "Act with the account",
  "permission.action.account.mailSearch": "Search mail in {account}",
  "permission.action.account.mailRead": "Read a message in {account}",
  "permission.action.account.filesList": "List files in {account}",
  "permission.action.account.filesRead": "Read a file in {account}",
  "permission.action.account.slackHistory": "Read recent channel messages in {account}",
  "permission.action.account.contactSearch": "Search contacts in {account}",
  "permission.action.account.mailSend": "Send mail from {account}",
  "permission.action.account.filesWrite": "Create a file in {account}",
  "permission.action.account.slackPost": "Post to a channel with {account}",
  "permission.action.account.contactUpdate": "Update a contact in {account}",
  "permission.target.account": "Account",
  "permission.target.resource": "Resource",
  "permission.target.recipients": "To",
  "permission.target.subject": "Subject",
  "permission.target.channel": "Channel",
  "permission.target.contact": "Contact",
  "permission.account.showContent": "Show the full content",
  "permission.account.hideContent": "Hide the content",
};

export default accountConnectorMessages;
