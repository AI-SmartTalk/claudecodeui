export { default as ChatInterface } from '@/modules/chat/ChatInterface';
export { getClaudeSettings } from '@/modules/chat/utils/chatStorage';
// ProjectMarkdown: used by the kanban module to render card text like chat messages.
export { ProjectMarkdown } from '@/modules/chat/transcript/ProjectMarkdown';
// ProjectMediaPlayer: used by the kanban card's "Médias" section to play project files.
export { ProjectMediaPlayer } from '@/modules/chat/transcript/ProjectMediaPlayer';
// ImageLightbox: used by the kanban card's attachment thumbnails for zoom + download.
export { ImageLightbox } from '@/modules/chat/transcript/ChatMessageImages';
