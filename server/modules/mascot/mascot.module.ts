import { mascotService } from '@/modules/mascot/services/mascot.service.js';
import { setSessionModelResolver, setSessionSystemPromptResolver } from '@/modules/websocket/index.js';

/** Makes every turn of a mascot session run with the mascot's personality, card context and own model. */
export function initializeMascot(): void {
  setSessionSystemPromptResolver((sessionId) => mascotService.buildSystemPrompt(sessionId));
  setSessionModelResolver((sessionId) => mascotService.resolveSessionModel(sessionId));
}
