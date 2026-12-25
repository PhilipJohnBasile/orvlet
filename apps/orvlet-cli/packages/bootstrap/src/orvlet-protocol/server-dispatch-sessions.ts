import { orvletProtocolMethods, type OrvletProtocolRequest } from "@orvlet/shared";
import {
  cancelBackgroundTask,
  closeSession,
  compactSession,
  createSession,
  forkSession,
  goalSession,
  listSessions,
  listSessionSubagents,
  readEvents,
  readMessages,
  readSession,
  resumeSession,
  sendPrompt,
  setMode,
  setOutputStyle,
  setPhoneControl,
  setModel,
  setThoughtLevel,
  stopSession,
  subscribeSession,
} from "./server-operations.js";
import { ProtocolRequestError } from "./server-types.js";
import type { ProtocolDispatchOwner } from "./server-operation-contracts.js";

export async function dispatchSessionsProtocolRequest(owner: ProtocolDispatchOwner, request: OrvletProtocolRequest) {
  switch (request.method) {
      case orvletProtocolMethods.sessionCreate:
        return await createSession(owner.context, request.params, request.trace);
      case orvletProtocolMethods.sessionResume:
        return await resumeSession(owner.context, request.params);
      case orvletProtocolMethods.sessionList:
        return await listSessions(owner.context, request.params);
      case orvletProtocolMethods.sessionSubagents:
        return await listSessionSubagents(owner.context, request.params);
      case orvletProtocolMethods.sessionRead:
        return await readSession(owner.context, request.params);
      case orvletProtocolMethods.sessionMessages:
        return await readMessages(owner.context, request.params);
      case orvletProtocolMethods.sessionEvents:
        return await readEvents(owner.context, request.params);
      case orvletProtocolMethods.sessionSubscribe:
        return await subscribeSession(owner.context, request.params);
      case orvletProtocolMethods.sessionSend:
        return await sendPrompt(owner.context, request.params);
      case orvletProtocolMethods.sessionStop:
        return await stopSession(owner.context, request.params);
      case orvletProtocolMethods.sessionCancelBackgroundTask:
        return await cancelBackgroundTask(owner.context, request.params);
      case orvletProtocolMethods.sessionFork:
        return await forkSession(owner.context, request.params);
      case orvletProtocolMethods.sessionCompact:
        return await compactSession(owner.context, request.params);
      case orvletProtocolMethods.sessionGoal:
        return await goalSession(owner.context, request.params);
      case orvletProtocolMethods.sessionSetModel:
        return await setModel(owner.context, request.params);
      case orvletProtocolMethods.sessionSetThoughtLevel:
        return await setThoughtLevel(owner.context, request.params);
      case orvletProtocolMethods.sessionSetMode:
        return await setMode(owner.context, request.params);
      case orvletProtocolMethods.sessionSetOutputStyle:
        return await setOutputStyle(owner.context, request.params);
      case orvletProtocolMethods.sessionSetPhoneControl:
        return await setPhoneControl(owner.context, request.params);
      case orvletProtocolMethods.sessionClose:
        return await closeSession(owner.context, request.params);
    default:
      throw new ProtocolRequestError(-32601, `Method not found: ${request.method}`);
  }
}
