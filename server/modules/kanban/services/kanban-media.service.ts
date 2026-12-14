import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { KanbanCardMediaDto, KanbanMediaReference } from '@/shared/types.js';

/** Most media listed on a card. */
const MAX_CARD_MEDIA = 20;
/** Media taken from one folder the agent named (`Music/CombatBaroque/`). */
const MAX_MEDIA_PER_FOLDER = 12;
/** How long a card's resolved media and a project's file index stay fresh. */
const CACHE_TTL_MS = 30_000;
/** Safety cap on the bare-name index of a huge project. */
const MAX_INDEXED_FILES = 200_000;
/** Generated or vendored folders never holding a file the agent means. */
const SKIPPED_DIRECTORIES = new Set([
  '.git', 'node_modules', 'Library', 'Temp', 'Logs', 'obj', 'Build', 'Builds', 'dist', '.next', '.cache', 'DerivedData',
]);

const MEDIA_KIND_BY_EXTENSION: Record<string, KanbanCardMediaDto['kind']> = {
  mp3: 'audio', wav: 'audio', m4a: 'audio', aac: 'audio', flac: 'audio', ogg: 'audio', oga: 'audio', opus: 'audio', aiff: 'audio', aif: 'audio',
  mp4: 'video', m4v: 'video', mov: 'video', webm: 'video',
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image',
};

function mediaKindOf(filePath: string): KanbanCardMediaDto['kind'] | null {
  const extension = path.extname(filePath).slice(1).toLowerCase();
  return MEDIA_KIND_BY_EXTENSION[extension] ?? null;
}

/** Strips link noise: `file://`, `./`, percent-encoding, `:line` suffixes. Null for web URLs. */
function cleanReference(raw: string): string | null {
  let value = raw.trim();
  if (!value || /^(https?:|data:|blob:|mailto:|tel:|#)/i.test(value)) return null;
  if (value.startsWith('file://')) value = value.slice('file://'.length);
  if (value.startsWith('./')) value = value.slice(2);
  try {
    value = decodeURI(value);
  } catch {
    // Keep the raw value when it is not valid percent-encoding.
  }
  return value.replace(/[?#].*$/, '').replace(/:\d+(?::\d+)?$/, '') || null;
}

/** The project-relative form of `absolutePath`, or null when it lies outside the project. */
function insideProject(projectRoot: string, absolutePath: string): string | null {
  const relative = path.relative(projectRoot, absolutePath);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join('/');
}

async function statOrNull(filePath: string) {
  try {
    return await fs.stat(filePath);
  } catch {
    return null;
  }
}

type FileIndex = { builtAt: number; byName: Map<string, string[]> };
const fileIndexes = new Map<string, Promise<FileIndex>>();

/** Every file of the project by base name, for references the agent gave without a folder. */
async function buildFileIndex(projectRoot: string): Promise<FileIndex> {
  const byName = new Map<string, string[]>();
  let indexed = 0;
  const walk = async (directory: string): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (indexed >= MAX_INDEXED_FILES) return;
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) await walk(entryPath);
      } else if (entry.isFile() && mediaKindOf(entry.name)) {
        indexed += 1;
        const list = byName.get(entry.name) ?? [];
        list.push(entryPath);
        byName.set(entry.name, list);
      }
    }
  };
  await walk(projectRoot);
  return { builtAt: Date.now(), byName };
}

async function fileIndexOf(projectRoot: string): Promise<FileIndex> {
  const cached = fileIndexes.get(projectRoot);
  if (cached) {
    const index = await cached;
    if (Date.now() - index.builtAt < CACHE_TTL_MS) return index;
  }
  const building = buildFileIndex(projectRoot);
  fileIndexes.set(projectRoot, building);
  building.catch(() => fileIndexes.delete(projectRoot));
  return building;
}

/** A bare file name the agent wrote: the project file with that name, the most recently modified if several. */
async function findByName(projectRoot: string, fileName: string): Promise<string | null> {
  const matches = (await fileIndexOf(projectRoot)).byName.get(fileName) ?? [];
  let best: { filePath: string; modifiedAt: number } | null = null;
  for (const match of matches) {
    const stats = await statOrNull(match);
    if (stats && (!best || stats.mtimeMs > best.modifiedAt)) best = { filePath: match, modifiedAt: stats.mtimeMs };
  }
  return best?.filePath ?? null;
}

/** The media files directly inside a folder the agent named, by name. */
async function mediaInFolder(folderPath: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(folderPath, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && mediaKindOf(entry.name))
      .map((entry) => path.join(folderPath, entry.name))
      .sort((left, right) => left.localeCompare(right))
      .slice(0, MAX_MEDIA_PER_FOLDER);
  } catch {
    return [];
  }
}

/** Turns what the agent wrote into existing project files (none when nothing matches). */
async function resolveReference(projectRoot: string, reference: KanbanMediaReference): Promise<string[]> {
  const cleaned = cleanReference(reference.rawPath);
  if (!cleaned) return [];
  const candidate = path.isAbsolute(cleaned) ? cleaned : path.join(projectRoot, cleaned);
  if (!insideProject(projectRoot, candidate)) return [];

  const stats = await statOrNull(candidate);
  if (stats?.isDirectory()) return mediaInFolder(candidate);
  if (!mediaKindOf(cleaned)) return [];
  if (stats?.isFile()) return [candidate];
  // Not where the agent said: a bare name (or a stale folder) is looked up by name.
  const found = await findByName(projectRoot, path.basename(cleaned));
  return found ? [found] : [];
}

type CachedCardMedia = { signature: string; resolvedAt: number; media: KanbanCardMediaDto[] };
const cardMediaCache = new Map<string, CachedCardMedia>();

/**
 * Used by the kanban service for the card detail route: the « Médias » of a
 * card, i.e. the project's audio, video and image files the agent named,
 * verified on disk. Bare names are found in the project, folders contribute
 * the media they contain, and missing files are dropped so no client shows a
 * broken player. Cached per card for 30 s (clients poll the card every few
 * seconds); `signature` changes whenever the thread does.
 */
export async function resolveCardMedia(
  cardId: string,
  projectRoot: string,
  references: KanbanMediaReference[],
  signature: string,
): Promise<KanbanCardMediaDto[]> {
  const cached = cardMediaCache.get(cardId);
  if (cached && cached.signature === signature && Date.now() - cached.resolvedAt < CACHE_TTL_MS) {
    return cached.media;
  }

  const seen = new Set<string>();
  const media: KanbanCardMediaDto[] = [];
  for (const reference of references) {
    if (media.length >= MAX_CARD_MEDIA) break;
    for (const absolutePath of await resolveReference(projectRoot, reference)) {
      const relativePath = insideProject(projectRoot, absolutePath);
      const kind = mediaKindOf(absolutePath);
      if (!relativePath || !kind || seen.has(relativePath)) continue;
      seen.add(relativePath);
      const fileName = path.basename(absolutePath);
      const label = reference.label.trim();
      // A link text naming one file is kept; a folder's files keep their own names.
      const name = label && label !== reference.rawPath.trim() && mediaKindOf(reference.rawPath) ? label : fileName;
      media.push({ path: relativePath, name, kind });
      if (media.length >= MAX_CARD_MEDIA) break;
    }
  }

  cardMediaCache.set(cardId, { signature, resolvedAt: Date.now(), media });
  return media;
}
