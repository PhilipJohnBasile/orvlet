const messages: Record<string, string> = {
  "settings.diagnostics.otlp.title": "OpenTelemetry export",
  "settings.diagnostics.otlp.description":
    "Send a small, redacted diagnostics export to an OTLP/HTTP receiver you own. This is off by default; nothing is sent until you choose Test or Send diagnostics now. Orvlet has no vendor receiver and never retries automatically.",
  "settings.diagnostics.otlp.switchLabel": "Send diagnostics to my receiver",
  "settings.diagnostics.otlp.switchDescription":
    "Allows Test and Send diagnostics now for the endpoints below. Turns on nothing by itself.",
  "settings.diagnostics.otlp.privacyNote":
    "Only aggregate 30-day usage counts, model and tool names, and one diagnostics span are sent. Task titles, project folders, messages, file paths, endpoint URLs and header values are never included. Header values are stored in the Host's credential store.",
  "settings.diagnostics.otlp.empty": "No receiver endpoints yet.",
  "settings.diagnostics.otlp.addEndpoint": "Add endpoint",
  "settings.diagnostics.otlp.save": "Save",
  "settings.diagnostics.otlp.send": "Send diagnostics now",
  "settings.diagnostics.otlp.saved": "Saved.",
  "settings.diagnostics.otlp.testPassed":
    "Test passed: the receiver accepted an empty {signal} export.",
  "settings.diagnostics.otlp.sent":
    "Sent {spans} {spanLabel} and {metrics} {metricLabel} to {receivers} {receiverLabel}.",
  "settings.diagnostics.otlp.someFailed": "Some receivers failed: {failures}",
  "settings.diagnostics.otlp.readProblem": "Could not read the OTLP export settings.",
  "settings.diagnostics.otlp.saveBeforeTest": "Save the endpoint before testing it.",
  "settings.diagnostics.otlp.enableBeforeSend":
    "Turn on OpenTelemetry export before sending diagnostics.",
  "settings.diagnostics.otlp.settingsFile": "Settings file: {path}",
  "settings.diagnostics.otlp.testNote":
    "Test sends an empty OTLP export to the saved endpoint and refuses redirects. It never reads the receiver's answer body.",
  "settings.diagnostics.otlp.span.one": "span",
  "settings.diagnostics.otlp.span.other": "spans",
  "settings.diagnostics.otlp.metricPoint.one": "metric point",
  "settings.diagnostics.otlp.metricPoint.other": "metric points",
  "settings.diagnostics.otlp.receiver.one": "receiver",
  "settings.diagnostics.otlp.receiver.other": "receivers",
  "settings.diagnostics.otlp.signal": "Signal",
  "settings.diagnostics.otlp.traces": "Traces",
  "settings.diagnostics.otlp.metrics": "Metrics",
  "settings.diagnostics.otlp.endpoint": "Endpoint",
  "settings.diagnostics.otlp.endpointAria": "{signal} endpoint",
  "settings.diagnostics.otlp.endpointPlaceholderTraces": "http://127.0.0.1:4318/v1/traces",
  "settings.diagnostics.otlp.endpointPlaceholderMetrics": "http://127.0.0.1:4318/v1/metrics",
  "settings.diagnostics.otlp.test": "Test",
  "settings.diagnostics.otlp.remove": "Remove",
  "settings.diagnostics.otlp.headerName": "Header name",
  "settings.diagnostics.otlp.headerValue": "Header value",
  "settings.diagnostics.otlp.headerPlaceholderSaved": "Saved; leave blank to keep",
  "settings.diagnostics.otlp.removeHeader": "Remove header",
  "settings.diagnostics.otlp.addHeader": "Add header",
  "settings.diagnostics.otlp.authorization": "Authorization",
};

export default messages;
