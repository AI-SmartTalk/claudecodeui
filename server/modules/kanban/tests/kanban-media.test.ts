import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, kanbanDb, projectsDb } from '@/modules/database/index.js';
import { kanbanService } from '@/modules/kanban/services/kanban.service.js';

/**
 * The card's « Médias » only lists files that exist: agents write bare names
 * (`boss_phase1.ogg`) and folders (`Music/CombatBaroque/`) as often as full
 * paths, and a dead entry is a player that answers 404 on the iPhone.
 */
test('a card lists the project media the agent named, resolved on disk', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'kanban-media-'));
  const projectRoot = path.join(tempDirectory, 'tropcuit');
  const music = path.join(projectRoot, 'TropCuit', 'Assets', 'Audio', 'Music');
  await mkdir(path.join(music, 'CombatBaroque'), { recursive: true });
  await mkdir(path.join(music, 'DonjonDemo'), { recursive: true });
  await mkdir(path.join(projectRoot, 'Library'), { recursive: true });
  await writeFile(path.join(music, 'CombatBaroque', 'boss_clavecin_chant.ogg'), 'ogg');
  await writeFile(path.join(music, 'CombatBaroque', 'combat_valse_chaos.ogg'), 'ogg');
  await writeFile(path.join(music, 'CombatBaroque', 'combat_valse_chaos.ogg.meta'), 'meta');
  await writeFile(path.join(music, 'DonjonDemo', 'boss_phase1.ogg'), 'ogg');
  await writeFile(path.join(projectRoot, 'Library', 'cached.ogg'), 'ogg');

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    const project = projectsDb.createProjectPath(projectRoot).project;
    assert.ok(project);
    const card = kanbanService.createCard(project.project_id, {
      title: 'Musique de boss', description: '', column: 'review', provider: 'claude', model: null, attachments: [],
    });
    kanbanDb.addComment({
      cardId: card.id,
      author: 'agent',
      body: 'Les trois morceaux sont dans `TropCuit/Assets/Audio/Music/CombatBaroque/`. Le réglage de `boss_phase1.ogg` est rouge. `cached.ogg` et `disparu.ogg`.',
    });
    kanbanDb.addComment({ cardId: card.id, author: 'user', body: 'Et [ça](perso/secret.mp3) ?' });
    kanbanDb.addComment({
      cardId: card.id,
      author: 'agent',
      body: [
        '1. Écouter : [Clavecin et chant](TropCuit/Assets/Audio/Music/CombatBaroque/boss_clavecin_chant.ogg).',
        '2. [le site](https://example.com/a.mp3), [ailleurs](/etc/hosts.mp3), [absent](captures/demo.mp4).',
      ].join('\n'),
    });

    const { media } = await kanbanService.getCardWithMedia(card.id);
    assert.deepEqual(media, [
      { path: 'TropCuit/Assets/Audio/Music/CombatBaroque/boss_clavecin_chant.ogg', name: 'Clavecin et chant', kind: 'audio' },
      { path: 'TropCuit/Assets/Audio/Music/CombatBaroque/combat_valse_chaos.ogg', name: 'combat_valse_chaos.ogg', kind: 'audio' },
      { path: 'TropCuit/Assets/Audio/Music/DonjonDemo/boss_phase1.ogg', name: 'boss_phase1.ogg', kind: 'audio' },
    ]);
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
});
