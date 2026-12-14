import { useMemo } from 'react';

import type { KanbanCardMedia } from '@/shared/types';
import { MarkdownWorkspaceContext } from '@/modules/chat/context/MarkdownWorkspaceContext';
import { MarkdownImage } from '@/modules/chat/transcript/MarkdownImage';
import { MarkdownMedia } from '@/modules/chat/transcript/MarkdownMedia';

type ProjectMediaPlayerProps = {
  /** DB projectId the media path resolves against. */
  projectId: string;
  media: KanbanCardMedia;
};

/**
 * Used by the kanban module's "Médias" section: plays a project audio/video
 * file or shows an image, served straight from the project (nothing copied).
 */
export function ProjectMediaPlayer({ projectId, media }: ProjectMediaPlayerProps) {
  const value = useMemo(() => ({ projectId }), [projectId]);
  return (
    <MarkdownWorkspaceContext.Provider value={value}>
      {media.kind === 'image' ? (
        <MarkdownImage src={media.path} alt={media.name} />
      ) : (
        <MarkdownMedia src={media.path} kind={media.kind} label={media.name} />
      )}
    </MarkdownWorkspaceContext.Provider>
  );
}
