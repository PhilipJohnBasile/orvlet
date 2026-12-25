// Row 1357 (specs/offline-mode.md, "Private inference on this Mac"; specs/model-cost-and-budgets.md,
// "/session"): the redacted export of a task compared, field by field, with the `/session` panel
// rendered for the same task. tests/fixtures/offline-private-inference-real-app.mjs runs it in the
// real app on a real local model: the panel is read from the page, the export is the file the
// Export… dialog saved (redacted JSON), the encryption warning is the dialog's own text, and the
// sockets, the model server and the storage path are observed outside the UI.
// packages/ui/test/sessionDisclosureExportAgreement.row1357.test.tsx checks that each field can fail.

/**
 * Reads the rendered `/session` panel. Self-contained so Playwright can run it in the page
 * (`page.evaluate(readSessionDisclosure)`); in a test pass the document.
 */
export function readSessionDisclosure(root = document) {
  const value = (key) => root.querySelector(`[data-session-info-value="${key}"]`)?.textContent ?? null;
  return {
    storage: value("storage"),
    taskId: value("id"),
    messages: value("messages"),
    offline: value("offline"),
    retention: value("retention"),
    encryption: value("encryption"),
    models: [...root.querySelectorAll("[data-session-info-model]")].map((line) => ({
      providerId: line.getAttribute("data-provider-id"),
      modelId: line.getAttribute("data-model-id"),
      // A JSON array; null is a reported model the panel shows as unknown.
      servedModelIds: JSON.parse(line.getAttribute("data-served-model-ids") ?? "[]"),
      configuredLine: line.querySelector("[data-session-info-configured-model]")?.textContent ?? null,
      kind: line.getAttribute("data-endpoint-kind"),
      text: line.textContent,
    })),
  };
}

const HOSTED_CLAIM = /zero data retention|confidential comput|not used for training|does not train|retention polic/iu;
const STORAGE_CLAIM = /retention|encrypt|zero data|confidential/iu;

const REDACTION_MARKER = "[REDACTED]";

/** The export's own facts: a signed/unsigned Task bundle (`entries[].kind`) or the redacted conversation JSON (`entries[].role`). */
function exportFacts(document, text) {
  const isConversation = document?.format === "orvlet-conversation";
  const entries = Array.isArray(document?.entries) ? document.entries : [];
  const kindOf = (entry) => (isConversation ? entry.role : entry.kind);
  return {
    format: isConversation ? "conversation-json" : "task-bundle",
    provider: isConversation ? null : (document?.settings?.provider ?? null),
    model: isConversation ? null : (document?.settings?.model ?? null),
    user: entries.filter((entry) => kindOf(entry) === "user").length,
    assistant: entries.filter((entry) => kindOf(entry) === "assistant").length,
    redactionApplied: isConversation ? document?.redacted === true : document?.redaction?.applied === true,
    redactionCount: isConversation ? text.split(REDACTION_MARKER).length - 1 : (document?.redaction?.count ?? 0),
  };
}

/**
 * Field-by-field agreement of one task's export with its rendered `/session` panel.
 * - `exported` is `{ document, text, notEncryptedWarning, redactionCountShown? }`: the parsed export
 *   (a Task bundle or the Export… dialog's redacted JSON), its exact saved text, the text of the
 *   export dialog's "not encrypted" warning as read from the page (null when the dialog showed
 *   none), and the redaction count the dialog showed.
 * - `redactedValues` are synthetic secrets the request carried.
 * - `observed` (optional) are observations of the same request outside the UI: `endpoints`, the
 *   `host:port` the app's sockets reached; `servedModelIds`, what the model server itself reported
 *   (normalized as the agent stores it); `storagePathExists`, whether the panel's storage path is a
 *   file on disk.
 * Returns one entry per field.
 */
export function compareExportWithSessionDisclosure({ disclosure, exported, redactedValues = [], observed }) {
  const { text } = exported;
  const document = exported.document ?? exported.bundle;
  const facts = exportFacts(document, text);
  const fields = [];
  const add = (field, exportValue, disclosureValue, agrees) =>
    fields.push({ field, export: exportValue, disclosure: disclosureValue, agrees: Boolean(agrees) });

  const providers = [...new Set(disclosure.models.map((model) => model.providerId))];
  const configured = [...new Set(disclosure.models.map((model) => model.modelId))];
  // The redacted conversation JSON records no provider or model; it must then name no other one.
  const namesOther = (values) => values.length !== 1;
  add("provider", facts.provider ?? "(not recorded in this format)", providers.join(", "),
    facts.format === "conversation-json" ? !namesOther(providers) : providers.length === 1 && facts.provider === providers[0]);
  add("model", facts.model ?? "(not recorded in this format)", configured.join(", "),
    facts.format === "conversation-json" ? !namesOther(configured) : configured.length === 1 && facts.model === configured[0]);
  // The export names (at most) the configured model; the panel's served model is the server's own
  // name for it, shown with the configured one as its secondary line, and never replaces it.
  const served = disclosure.models.flatMap((model) => model.servedModelIds);
  add("servedModel", facts.model ?? "(not recorded in this format)", served.map((id) => id ?? "unknown model").join(", ") || "(not reported)",
    disclosure.models.every((model) =>
      model.servedModelIds.length === 0 ||
      (model.servedModelIds.length === 1 && model.servedModelIds[0] === model.modelId) ||
      model.configuredLine === `Configured as ${model.modelId}`));

  const counts = /^[\d,]+ \(([\d,]+) from you, ([\d,]+) from the assistant\)$/u.exec(disclosure.messages ?? "");
  const user = counts ? Number(counts[1].replaceAll(",", "")) : null;
  const assistant = counts ? Number(counts[2].replaceAll(",", "")) : null;
  add("userPrompts", facts.user, user, user !== null && facts.user === user);
  // One stored assistant message per model response; the export keeps those with visible text.
  add("assistantAnswers", facts.assistant, assistant,
    assistant !== null && facts.assistant >= 1 && facts.assistant <= assistant);

  // Every synthetic secret is gone (home-folder paths are shortened rather than marked, so the
  // marker count can be lower than the number of values); the count the dialog showed, when given,
  // is the number of markers in the saved file.
  const leaked = redactedValues.filter((secret) => text.includes(secret));
  const shown = exported.redactionCountShown;
  add("redaction", { applied: facts.redactionApplied, count: facts.redactionCount, shown: shown ?? null, leaked: leaked.length },
    "(the panel shows no content)",
    facts.redactionApplied && leaked.length === 0 && (redactedValues.length === 0 || facts.redactionCount >= 1) &&
      (shown === undefined || shown === (facts.format === "conversation-json" ? facts.redactionCount : text.split(REDACTION_MARKER).length - 1)));

  // The panel's Encryption row and the export dialog's own warning: when encryption is on, the
  // dialog says the exported file is not encrypted; when it is off, it says nothing.
  const encryptionOn = /^On\b/u.test(disclosure.encryption ?? "");
  const warning = exported.notEncryptedWarning ?? null;
  const plaintextFile = !text.startsWith("orvenc");
  add("encryption", { plaintextFile, notEncryptedWarning: warning }, disclosure.encryption,
    disclosure.encryption !== null && plaintextFile &&
      (encryptionOn ? /exported file is not encrypted/iu.test(warning ?? "") : warning === null));

  const { entries: _entries, ...metadata } = document ?? {};
  const exportClaims = STORAGE_CLAIM.test(JSON.stringify(metadata));
  const panelText = [disclosure.retention, disclosure.encryption, ...disclosure.models.map((model) => model.text)].join(" ");
  add("hostedGuarantees", exportClaims ? "claims storage terms" : "none", HOSTED_CLAIM.test(panelText) ? "claims hosted terms" : "none",
    !exportClaims && !HOSTED_CLAIM.test(panelText));

  if (observed) {
    if (observed.endpoints) {
      const shown = [...new Set(disclosure.models.map((model) => /\(([^()]+)\)$/u.exec(model.text ?? "")?.[1] ?? null))];
      add("endpoint", observed.endpoints, shown.join(", "),
        shown.length > 0 && shown.every((endpoint) => endpoint !== null && observed.endpoints.includes(endpoint)));
    }
    if (observed.servedModelIds) {
      add("servedModelObserved", observed.servedModelIds, served.join(", ") || "(not reported)",
        served.length > 0 && served.every((id) => id !== null && observed.servedModelIds.includes(id)));
    }
    if (observed.storagePathExists !== undefined) {
      add("storage", observed.storagePathExists ? "file exists" : "missing", disclosure.storage,
        observed.storagePathExists === true && Boolean(disclosure.storage));
    }
  }
  return fields;
}
