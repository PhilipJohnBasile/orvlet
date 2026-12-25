/** English strings for MCP server forms (specs/mcp-elicitation.md). */
const mcpElicitationMessages: Record<string, string> = {
  "mcpElicitation.awaitingReissue": "This question was retained after its connection ended. Send a message to resume the agent. It must reissue the question before you can answer; some agents cannot do this.",
  "mcpElicitation.title": "Request from MCP server “{server}”",
  "mcpElicitation.agentTitle": "Question from agent “{server}”",
  "mcpElicitation.agentUntrusted":
    "This text and these fields come from the external agent, not from Orvlet. Your answer is sent only to that agent. Do not enter passwords or other secrets.",
  "mcpElicitation.agentUrlTitle": "Agent “{server}” asks you to open a link",
  "mcpElicitation.agentUrlUntrusted":
    "This message and URL come from the external agent, not Orvlet. The page is outside Orvlet and Orvlet will not send it your credentials. Open it only if you expected this request.",
  "mcpElicitation.untrusted":
    "This text and these fields come from the MCP server, not from Orvlet. Your answer is sent only to this server. Do not enter passwords or other secrets.",
  "mcpElicitation.secretTitle": "The agent asks you for a secret",
  "mcpElicitation.secretNote":
    "Orvlet stores the value in your credential store. The agent never sees it: it gets a reference that works once, in this project, for 24 hours (or a private file).",
  "mcpElicitation.secretFileNote":
    "Kept out of chat, in a private mode-0600 file this agent's commands can read. Removed after use or after 24 hours.",
  "mcpElicitation.secretFilesNote":
    "Kept out of chat, in private mode-0600 files this agent's commands can read. Removed after use or after 24 hours.",
  "mcpElicitation.secretShow": "Show {label}",
  "mcpElicitation.secretHide": "Hide {label}",
  "mcpElicitation.secretUseReference": "Use secret reference",
  "mcpElicitation.secretEnterValue": "Enter value",
  "mcpElicitation.secretReferencePlaceholder": "op://vault/item/field or cmd://provider/key",
  "mcpElicitation.secretReferenceInvalid": "Use a valid reference like op://vault/item/field or cmd://provider/key.",
  "mcpElicitation.secretOpenSignIn": "Open {host}",
  "mcpElicitation.secretSignInFailed": "Orvlet could not open this sign-in link in your browser.",
  "mcpElicitation.secretSignInUnavailable": "A system browser is unavailable here.",
  "mcpElicitation.required": "Required",
  "mcpElicitation.noChoice": "No choice",
  "mcpElicitation.submit": "Submit",
  "mcpElicitation.decline": "Decline",
  "mcpElicitation.dismiss": "Dismiss",
  "mcpElicitation.reopen": "Show unanswered agent request",
  "mcpElicitation.cancel": "Cancel",
  "mcpElicitation.invalidForm": "This server sent a form Orvlet cannot show. Decline or cancel it.",
  "mcpElicitation.urlTitle": "MCP server “{server}” asks you to open a link",
  "mcpElicitation.urlUntrusted":
    "This message and URL come from the MCP server, not Orvlet. The page is outside Orvlet and Orvlet will not send it your credentials. Open it only if you expected this request.",
  "mcpElicitation.urlHost": "Host",
  "mcpElicitation.urlAddress": "Full URL",
  "mcpElicitation.openLink": "Open link",
  "mcpElicitation.invalidUrl": "This server sent a URL Orvlet cannot safely open. Decline or cancel the request.",
  "mcpElicitation.urlOpenFailed": "Orvlet could not confirm that the browser opened this link. The server has not been told that you accepted.",
  "mcpElicitation.urlOpenUnavailable": "A system browser is unavailable here, so Orvlet cannot open this link.",
  "mcpElicitation.noFields": "The server asks for confirmation only.",
  "mcpElicitation.timeLeft": "The tool call that asked ends in {seconds} s; after that the form is cancelled.",
  "mcpElicitation.urlTimeLeft": "The tool call that asked ends in {seconds} s; after that the link request is cancelled.",
  "mcpElicitation.expired": "The tool call that asked has ended. Nothing more is sent to the server.",
  "mcpElicitation.secretWarning": "This looks like a password or key. Enter it only if you trust this server with it.",
  "mcpBridge.secretStoreUnavailable": "This Orvlet cannot store the secret right now. Nothing was saved.",
  "mcpBridge.secretStoreFailed": "Orvlet could not store the secret. Nothing was saved.",
};

export default mcpElicitationMessages;
