import { useEffect, useState } from 'react';
import { FileAudio, FileVideo, FileWarning } from 'lucide-react';

import { api } from '@/shared/api';
import { getPreviewKind, getPreviewMimeType, toWorkspacePath } from '@/shared/utils';
import { useMarkdownWorkspaceProjectId } from '@/modules/chat/context/MarkdownWorkspaceContext';

export type MarkdownMediaKind = 'audio' | 'video';

/**
 * Returns 'audio' or 'video' when a markdown src/href points at a workspace
 * media file the browser can play, otherwise null. Web/data/blob URLs are left
 * to the browser (null). Used by Markdown (links) and MarkdownImage (`![](x.mp3)`).
 */
export function getWorkspaceMediaKind(src?: string): MarkdownMediaKind | null {
  if (!src || /^(https?:|data:|blob:|mailto:|tel:|#)/i.test(src.trim())) {
    return null;
  }
  const path = toWorkspacePath(src).replace(/[?#].*$/, '');
  const kind = getPreviewKind(path);
  return kind === 'audio' || kind === 'video' ? kind : null;
}

type LoadedMedia = { key: string; url: string | null; failed: boolean };

// Fetches the file through the authenticated route (a bare <audio src> cannot
// carry the auth header) and exposes it as an object URL, with the MIME type
// pinned from the extension when the server sends a generic one.
function useWorkspaceMediaUrl(src: string, projectId: string | null) {
  const key = `${projectId ?? ''}:${src}`;
  const [loaded, setLoaded] = useState<LoadedMedia | null>(null);

  useEffect(() => {
    if (!projectId) {
      return;
    }
    let objectUrl: string | null = null;
    const controller = new AbortController();
    const path = toWorkspacePath(src).replace(/[?#].*$/, '');

    const load = async () => {
      try {
        const response = await api.readFileBlob(projectId, path, { signal: controller.signal });
        if (!response.ok) {
          setLoaded({ key, url: null, failed: true });
          return;
        }
        const blob = await response.blob();
        const fallbackMime = getPreviewMimeType(path);
        const kind = getPreviewKind(path);
        const isGeneric = !blob.type || blob.type === 'application/octet-stream';
        const mislabeled = Boolean(kind) && Boolean(fallbackMime) && !blob.type.startsWith(`${kind}/`);
        const typed = (isGeneric || mislabeled) && fallbackMime ? new Blob([blob], { type: fallbackMime }) : blob;
        if (controller.signal.aborted) {
          return;
        }
        objectUrl = URL.createObjectURL(typed);
        setLoaded({ key, url: objectUrl, failed: false });
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') {
          return;
        }
        setLoaded({ key, url: null, failed: true });
      }
    };

    void load();
    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [key, projectId, src]);

  if (!projectId) {
    return { url: null, failed: true };
  }
  const current = loaded && loaded.key === key ? loaded : null;
  return { url: current?.url ?? null, failed: current?.failed ?? false };
}

type MarkdownMediaProps = { src: string; kind: MarkdownMediaKind; label?: string };

/**
 * Inline audio/video player for a project file the model referenced in chat,
 * so the user can listen or watch (e.g. from a phone) without the file being
 * copied anywhere. Used by the chat Markdown link and image renderers.
 */
export function MarkdownMedia({ src, kind, label }: MarkdownMediaProps) {
  const projectId = useMarkdownWorkspaceProjectId();
  const { url, failed } = useWorkspaceMediaUrl(src, projectId);
  const name = label || toWorkspacePath(src).split('/').pop() || src;
  const Icon = kind === 'video' ? FileVideo : FileAudio;

  if (failed) {
    return (
      <span
        className="my-1 inline-flex max-w-full items-center gap-1.5 rounded-md border border-border/60 bg-muted px-2 py-1 text-xs text-muted-foreground"
        title={src}
      >
        <FileWarning className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{name}</span>
      </span>
    );
  }

  return (
    <span className="my-2 block max-w-md rounded-xl border border-border/50 bg-muted/30 p-2 shadow-sm" data-testid="markdown-media">
      <span className="mb-1.5 flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">{name}</span>
      </span>
      {!url ? (
        <span className="block h-10 animate-pulse rounded-md bg-muted" />
      ) : kind === 'video' ? (
        <video src={url} controls playsInline preload="metadata" className="block max-h-96 w-full rounded-md bg-black" />
      ) : (
        <audio src={url} controls preload="metadata" className="block w-full" />
      )}
    </span>
  );
}
