import { mascotService } from '@/modules/mascot/services/mascot.service.js';
import { setSessionSystemPromptResolver } from '@/modules/websocket/index.js';

/** Makes every turn of a mascot session run with the mascot's personality and card context. */
export function initializeMascot(): void {
  setSessionSystemPromptResolver((sessionId) => mascotService.buildSystemPrompt(sessionId));
}
