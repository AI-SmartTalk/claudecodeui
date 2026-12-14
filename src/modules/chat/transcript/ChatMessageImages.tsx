import { useEffect, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';
import { Download, X, ZoomIn, ZoomOut } from 'lucide-react';

import { api } from '@/shared/api';
import type { ChatImage } from '@/shared/types';

type ChatMessageImagesProps = {
  images: ChatImage[];
  projectId?: string | null;
};

/**
 * Resolves one chat image to a displayable src. Inline data URLs are used
 * directly; path-based attachments are fetched as blobs (a bare <img src>
 * cannot carry the auth header) — first from the global assets route
 * (`~/.cloudcli/assets`), then from the project files route as a fallback for
 * sessions recorded before attachments moved to the global store.
 */
function useChatImageSrc(image: ChatImage, projectId?: string | null): { src: string | null; failed: boolean } {
  const [src, setSrc] = useState<string | null>(image.data || null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (image.data) {
      setSrc(image.data);
      setFailed(false);
      return;
    }

    const imagePath = image.path;
    if (!imagePath) {
      setSrc(null);
      setFailed(true);
      return;
    }

    const filename = imagePath.split(/[\\/]/).pop() || '';
    let objectUrl: string | null = null;
    const controller = new AbortController();

    const candidateRequests: Array<() => Promise<Response>> = [
      () => api.assets.image(filename, { signal: controller.signal }),
      ...(projectId
        ? [() => api.readFileBlob(projectId, imagePath, { signal: controller.signal })]
        : []),
    ];

    const load = async () => {
      setFailed(false);
      for (const requestCandidate of candidateRequests) {
        try {
          const response = await requestCandidate();
          if (!response.ok) {
            continue;
          }
          const blob = await response.blob();
          objectUrl = URL.createObjectURL(blob);
          setSrc(objectUrl);
          return;
        } catch (error) {
          if (error instanceof Error && error.name === 'AbortError') {
            return;
          }
        }
      }
      setSrc(null);
      setFailed(true);
    };

    void load();

    return () => {
      controller.abort();
      if (objectUrl) {
        URL.revokeObjectURL(objectUrl);
      }
    };
  }, [image.data, image.path, projectId]);

  return { src, failed };
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 6;

type ZoomState = { scale: number; x: number; y: number };

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** File name for a downloaded image: the alt text when it looks like a file name, else a generic one. */
function downloadName(alt: string, src: string): string {
  if (/\.(png|jpe?g|gif|webp|svg|avif|heic)$/i.test(alt)) {
    return alt.split(/[\\/]/).pop() || alt;
  }
  return `${alt.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || 'image'}.${src.startsWith('data:image/jpeg') ? 'jpg' : 'png'}`;
}

/**
 * Fullscreen image overlay in the claude.ai style: dark backdrop, centered
 * image, closes on backdrop click, close button, or Escape. The image can be
 * zoomed (pinch, wheel, double tap/click, +/- buttons), panned while zoomed,
 * and saved with the download button. The app viewport disables native page
 * zoom, so the gestures are handled here with pointer events.
 *
 * Used by chat's ChatMessageImages and ComposerAttachment to expand a
 * thumbnail to full size, and through ProjectMediaPlayer by the kanban
 * module's card media.
 */
export function ImageLightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const { t } = useTranslation();
  const [zoom, setZoom] = useState<ZoomState>({ scale: 1, x: 0, y: 0 });
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ distance: number; scale: number } | null>(null);
  const lastTap = useRef(0);
  const moved = useRef(false);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose]);

  const setScale = (updater: (current: ZoomState) => number) => {
    setZoom((current) => {
      const scale = clamp(updater(current), MIN_ZOOM, MAX_ZOOM);
      // Back at 1x the image recenters.
      return scale === MIN_ZOOM ? { scale, x: 0, y: 0 } : { ...current, scale };
    });
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLImageElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    moved.current = false;
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      gesture.current = { distance: Math.hypot(a.x - b.x, a.y - b.y) || 1, scale: zoom.scale };
    }
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLImageElement>) => {
    const previous = pointers.current.get(event.pointerId);
    if (!previous) return;
    const next = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, next);
    if (pointers.current.size >= 2 && gesture.current) {
      const [a, b] = [...pointers.current.values()];
      const ratio = (Math.hypot(a.x - b.x, a.y - b.y) || 1) / gesture.current.distance;
      const start = gesture.current.scale;
      moved.current = true;
      setScale(() => start * ratio);
    } else if (pointers.current.size === 1 && zoom.scale > 1) {
      const dx = next.x - previous.x;
      const dy = next.y - previous.y;
      if (Math.abs(dx) + Math.abs(dy) > 0) moved.current = true;
      setZoom((current) => ({ ...current, x: current.x + dx, y: current.y + dy }));
    }
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLImageElement>) => {
    pointers.current.delete(event.pointerId);
    if (pointers.current.size < 2) gesture.current = null;
    if (event.type === 'pointerup' && !moved.current && pointers.current.size === 0) {
      const now = Date.now();
      if (now - lastTap.current < 300) {
        setScale((current) => (current.scale > 1 ? 1 : 2.5));
        lastTap.current = 0;
      } else {
        lastTap.current = now;
      }
    }
  };

  const handleDownload = (event: ReactMouseEvent) => {
    event.stopPropagation();
    const link = document.createElement('a');
    link.href = src;
    link.download = downloadName(alt, src);
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const controlClass = 'rounded-full bg-white/10 p-2 text-white transition-colors hover:bg-white/20';
  const stop = (event: ReactMouseEvent) => event.stopPropagation();

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 backdrop-blur-sm"
      onClick={onClose}
      onWheel={(event) => setScale((current) => current.scale * Math.exp(-event.deltaY * 0.002))}
      role="dialog"
      aria-modal="true"
      aria-label={alt}
    >
      <div
        className="absolute right-4 top-4 flex gap-2"
        style={{ top: 'max(1rem, env(safe-area-inset-top))' }}
        onClick={stop}
      >
        <button type="button" onClick={() => setScale((c) => c.scale / 1.5)} aria-label={t('chat:misc.zoomOut', { defaultValue: 'Zoom out' })} className={controlClass}>
          <ZoomOut className="h-5 w-5" />
        </button>
        <button type="button" onClick={() => setScale((c) => c.scale * 1.5)} aria-label={t('chat:misc.zoomIn', { defaultValue: 'Zoom in' })} className={controlClass}>
          <ZoomIn className="h-5 w-5" />
        </button>
        <button type="button" onClick={handleDownload} aria-label={t('chat:misc.downloadImage', { defaultValue: 'Download image' })} className={controlClass}>
          <Download className="h-5 w-5" />
        </button>
        <button type="button" onClick={onClose} aria-label={t('chat:misc.closeImagePreview')} className={controlClass}>
          <X className="h-5 w-5" />
        </button>
      </div>
      <img
        src={src}
        alt={alt}
        draggable={false}
        onClick={stop}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        style={{
          transform: `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`,
          touchAction: 'none',
          cursor: zoom.scale > 1 ? 'grab' : 'zoom-in',
        }}
        className="max-h-[90vh] max-w-[92vw] select-none rounded-lg object-contain shadow-2xl"
      />
    </div>,
    document.body,
  );
}

function ChatMessageImage({ image, projectId }: { image: ChatImage; projectId?: string | null }) {
  const { t } = useTranslation();
  const { src, failed } = useChatImageSrc(image, projectId);
  const [expanded, setExpanded] = useState(false);
  const alt = image.name || 'Attached image';

  if (failed) {
    return (
      <div className="flex h-28 w-28 items-center justify-center rounded-xl border border-border/50 bg-muted px-2 text-center text-[10px] text-muted-foreground">
        {alt}
      </div>
    );
  }

  if (!src) {
    return <div className="h-28 w-28 animate-pulse rounded-xl border border-border/50 bg-muted" />;
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setExpanded(true)}
        aria-label={t('chat:misc.expandImage', { name: alt })}
        className="block overflow-hidden rounded-xl border border-border/50 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary/60"
      >
        <img
          src={src}
          alt={alt}
          className="h-28 w-28 cursor-zoom-in object-cover transition-transform duration-200 hover:scale-105"
        />
      </button>
      {expanded && <ImageLightbox src={src} alt={alt} onClose={() => setExpanded(false)} />}
    </>
  );
}

/**
 * Image attachments for a user turn, rendered claude.ai-style: standalone
 * rounded square cards shown above the message bubble. Each thumbnail
 * expands to a fullscreen lightbox on click.
 *
 * Rendered by chat's MessageComponent for the images attached to a user turn.
 */
export default function ChatMessageImages({ images, projectId }: ChatMessageImagesProps) {
  if (!images || images.length === 0) {
    return null;
  }

  return (
    <div className="flex flex-wrap justify-end gap-2">
      {images.map((image, index) => (
        <ChatMessageImage key={image.path || image.name || index} image={image} projectId={projectId} />
      ))}
    </div>
  );
}
