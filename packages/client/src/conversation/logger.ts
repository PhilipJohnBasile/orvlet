import { createServiceLogger } from "@orvlet/services/logger/serviceLogger";
type Log = (...args: unknown[]) => void;
interface ConversationLogger { debug: Log; info: Log; warn: Log; lifecycle: { info: Log; warn: Log } }
const service = createServiceLogger("conversation");
const info: Log = (...args) => service.info(undefined, ...args);
const warn: Log = (...args) => service.warn(undefined, ...args);
export let logger: ConversationLogger = { debug: (...args) => service.debug(undefined, ...args), info, warn, lifecycle: { info, warn } };
export function setConversationLogger(value: ConversationLogger): void { logger = value; }
