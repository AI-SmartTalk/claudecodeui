import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, kanbanDb, projectsDb } from '@/modules/database/index.js';
import { kanbanService } from '@/modules/kanban/services/kanban.service.js';

test('a card lists the project media the agent linked, for its "Médias" section', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'kanban-media-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();
  try {
    const project = projectsDb.createProjectPath('/workspace/tropcuit').project;
    assert.ok(project);
    const card = kanbanService.createCard(project.project_id, {
      title: 'Musique de boss', description: '', column: 'review', provider: 'claude', model: null, attachments: [],
    });
    kanbanDb.addComment({
      cardId: card.id,
      author: 'agent',
      body: 'Pour réécouter : ouvre `TropCuit/Assets/Music/combat_valse_chaos.ogg`.',
    });
    kanbanDb.addComment({ cardId: card.id, author: 'user', body: 'Et [ça](perso/secret.mp3) ?' });
    kanbanDb.addComment({
      cardId: card.id,
      author: 'agent',
      body: [
        '1. Écouter le morceau : [boss_clavecin_chant.ogg](TropCuit/Assets/Music/boss_clavecin_chant.ogg).',
        '2. Démo : ![Le combat](captures/demo.mp4) et [le site](https://example.com/a.mp3).',
        '3. Code : `TropCuit/Assets/Scripts/DungeonAudioDirector.cs`.',
      ].join('\n'),
    });

    const { media } = kanbanService.getCard(card.id);
    assert.deepEqual(media, [
      { path: 'TropCuit/Assets/Music/boss_clavecin_chant.ogg', name: 'boss_clavecin_chant.ogg', kind: 'audio' },
      { path: 'captures/demo.mp4', name: 'Le combat', kind: 'video' },
      { path: 'TropCuit/Assets/Music/combat_valse_chaos.ogg', name: 'combat_valse_chaos.ogg', kind: 'audio' },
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
