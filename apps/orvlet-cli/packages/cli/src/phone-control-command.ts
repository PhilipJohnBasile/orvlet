/**
 * CLI command for chat-scoped physical phone control inspection & validation
 * (specs/orvlet-engine-tensorfold-rows-1702-1706.md, row 1706).
 */
import {
  validateAndroidTypedText,
  validateAndroidWirelessPairing,
  validateWebDriverAgentEndpoint,
} from "@orvlet/shared";

export interface PhoneControlCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

export async function runPhoneControlCommand(
  context: PhoneControlCommandContext,
): Promise<number> {
  const [sub, ...rest] = context.argv;
  if (sub === "check-wda") {
    const endpoint = rest[0] ?? "";
    const result = validateWebDriverAgentEndpoint(endpoint);
    context.stdout.write(`${JSON.stringify(result)}\n`);
    return result.ok ? 0 : 1;
  }
  if (sub === "check-adb-pair") {
    const host = rest[0] ?? "";
    const pairingPort = Number(rest[1] ?? "0");
    const connectionPort = Number(rest[2] ?? "0");
    const pairingCode = rest[3] ?? "";
    const result = validateAndroidWirelessPairing({
      host,
      pairingPort,
      connectionPort,
      pairingCode,
    });
    context.stdout.write(`${JSON.stringify(result)}\n`);
    return result.ok ? 0 : 1;
  }
  if (sub === "check-text") {
    const text = rest.join(" ");
    const result = validateAndroidTypedText(text);
    context.stdout.write(`${JSON.stringify(result)}\n`);
    return result.ok ? 0 : 1;
  }
  context.stderr.write(
    "Usage: orvlet phone-control <check-wda <url> | check-adb-pair <host> <pairPort> <connPort> <code> | check-text <text>>\n",
  );
  return 1;
}
