import { type Server } from "node:http";
import { ChatGptPlanAuthError } from "./chatgptPlanOAuthTypes.js";

export function listenLoopback(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(new ChatGptPlanAuthError("callback-listener-failed", "Could not start the local ChatGPT sign-in callback."));
      void error;
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(0, "127.0.0.1");
  });
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
    // The one-shot callback server keeps no keep-alive connection open after sign-in ends.
    server.closeAllConnections();
  });
}
