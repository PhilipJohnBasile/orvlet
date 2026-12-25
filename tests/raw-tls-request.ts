// A raw HTTP/1.1 request over TLS for listener tests: sends the request target exactly as given (a
// normal client would refuse or rewrite a malformed one) and returns the status line, or "no answer"
// when the listener does not answer within the time limit.
import { connect } from "node:tls";

export function rawTlsRequest(options: {
  port: number;
  ca: string;
  target: string;
  host: string;
  timeoutMs?: number;
}): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port: options.port, ca: options.ca, checkServerIdentity: () => undefined });
    let received = "";
    const timer = setTimeout(() => {
      socket.destroy();
      resolve("no answer");
    }, options.timeoutMs ?? 2_000);
    socket.once("secureConnect", () => {
      socket.write(`GET ${options.target} HTTP/1.1\r\nHost: ${options.host}\r\nConnection: close\r\n\r\n`);
    });
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      received += chunk;
      const end = received.indexOf("\r\n");
      if (end > 0) {
        clearTimeout(timer);
        socket.destroy();
        resolve(received.slice(0, end));
      }
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}
