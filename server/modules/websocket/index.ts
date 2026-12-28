export { WS_OPEN_STATE, connectedClients } from './services/websocket-state.service.js';
export { createWebSocketServer } from './services/websocket-server.service.js';
export { chatRunRegistry } from './services/chat-run-registry.service.js';
// Consumed by the providers module's sessions watcher, which announces the
// sessions it (re)indexed from disk through the same builder the chat gateway
// uses, so both paths put the identical delta on the wire.
export { broadcastSessionUpserted, broadcastSessionUpsertedBatch } from './services/session-upsert-broadcast.service.js';
// runDetachedChatTurn: used by the scheduled-messages module to run a turn
// from a timer, with no socket to stream to or report errors on.
export { runDetachedChatTurn } from './services/chat-websocket.service.js';
export type { ProviderRuntimeGateway } from './services/chat-websocket.service.js';
// setSessionSystemPromptResolver: used by the mascot module to attach its personality to its sessions' turns.
export { setSessionSystemPromptResolver, setChatTurnContext } from './services/chat-websocket.service.js';
// setSessionAllowedToolsResolver: used by the mascot module to pre-approve its kanban tools, so a phone user is never asked.
export { setSessionAllowedToolsResolver } from './services/chat-websocket.service.js';
// setSessionModelResolver: used by the mascot module to run its conversations on the mascot model (Opus by default).
export { setSessionModelResolver } from './services/chat-websocket.service.js';
// addSessionModelOverrideResolver: used by the Kanban module so a card's conversation keeps the card's model.
export { addSessionModelOverrideResolver } from './services/chat-websocket.service.js';
// addSessionBypassPermissionsResolver: used by the mascot and Kanban modules so their sessions never ask for a permission (driven from a phone).
export { addSessionBypassPermissionsResolver } from './services/chat-websocket.service.js';
