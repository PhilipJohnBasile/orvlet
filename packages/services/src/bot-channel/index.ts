// Public entry of the bot-channel protocol clients (specs/bot-channel.md) for Main's messaging
// channel connectors (specs/messaging-channels.md, "WeChat and Feishu", row 1620).
export {
  BotChannelTransportError,
  createWechatIlinkClient,
  runWechatQrLogin,
  type BotFetch,
  type WechatIlinkClient,
  type WechatIlinkClientOptions,
  type WechatLoginResult,
  type WechatUpdates,
} from "./wechatIlinkClient.js";
export {
  createFeishuClient,
  openFeishuConnection,
  type BotWebSocket,
  type BotWebSocketFactory,
  type FeishuClient,
  type FeishuClientOptions,
  type FeishuConnection,
  type FeishuConnectionState,
  type FeishuEndpoint,
} from "./feishuClient.js";
export {
  createBotChannelService,
  type BotChannelOutcome,
  type BotChannelService,
  type BotChannelTaskPort,
  type BotChannelTaskRequest,
  type BotChannelTaskResult,
  type BotChannelTransport,
} from "./botChannelService.js";
export {
  createBotChannelRouter,
  type BotChannelRouter,
} from "./botChannelRouter.js";
export {
  createFeishuEventHandler,
  createFeishuEventHandler as handleFeishuEnvelope,
  createFeishuReplySink,
  createWechatReplySink,
  runWechatChannel,
  type BotRunnerState,
} from "./botChannelTransports.js";
export type {
  BotConversationRef,
  BotDecisionHandle,
  BotPendingDecision,
  BotReplySink,
  BotRouterOutcome,
  BotSessionPort,
  BotTaskEvent,
  BotTaskReplyHandle,
  BotTaskReplyState,
} from "./botChannelTypes.js";
