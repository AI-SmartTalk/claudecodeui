import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';

import express from 'express';
import type { ErrorRequestHandler } from 'express';

import { initializeDatabase, projectsDb, kanbanDb, sessionsDb } from '@/modules/database/index.js';

import { kanbanService, setKanbanAgentRunner } from '../../services/kanban.service.js';
import { createKanbanAgentRunner } from '../../services/kanban-agent.service.js';
import routes from '../../kanban.routes.js';
// Explicitly launched by the iOS simulator tests. Never use a developer's DB or migrate legacy data.
if (process.env.MAESTRO_IOS_FIXTURE !== '1') throw Error('Set MAESTRO_IOS_FIXTURE=1 for simulator tests.');
const root = mkdtempSync(join(tmpdir(), 'practiceQA-'));
process.env.DATABASE_PATH = join(root, 'isolated.db');
writeFileSync(process.env.DATABASE_PATH, '');
await initializeDatabase();
const ids: Record<string, string> = {},
  replies = new Map<string, string>(),
  transitions: string[] = [];
const runner = createKanbanAgentRunner({
  createSession(provider, path, title) {
    const id = randomUUID();
    sessionsDb.createAppSession(id, provider, path, title);
    return id;
  },
  getProjectPath: (id) => projectsDb.getProjectPathById(id),
  getDefaultModel: async () => null,
  abortSession: async () => true,
  sessionExists: () => true,
  isSessionBusy: () => false,
  readLastAssistantMessage: async (id) => replies.get(id) ?? 'Terminé',
  async runTurn({ sessionId, content }) {
    if (content.includes('JSON seul.')) {
      const rows = JSON.parse(content.split('JSON seul.\n').at(-1)!) as { id: string }[];
      const batch = content.includes('une seule fois');
      const feedback = content.includes('Retour utilisateur');
      const results = rows.map(({ id }, i) => ({
        id,
        status: batch ? (i ? 'fail' : 'pass') : feedback ? 'pass' : 'waiting',
        proof: batch
          ? i
            ? 'Recherche sensible aux accents.'
            : 'Filtre par projet vérifié.'
          : feedback
            ? 'Résultat confirmé.'
            : 'Confirmation attendue.',
        next: batch
          ? i
            ? 'Normaliser les titres avant comparaison.'
            : 'Confirmer sur iPhone.'
          : 'Ouvrez la liste et vérifiez le filtre.',
      }));
      console.log(
        'RESULTS',
        results.map((r) => r.status),
      );
      replies.set(sessionId, JSON.stringify(results));
    }
    return { started: true, error: null };
  },
  onCardMoved: (id, column) => transitions.push(column),
});
setKanbanAgentRunner(runner);
const create = (project: string, title: string, column: 'review' | 'todo' | 'done' = 'review') =>
  kanbanService.createCard(project, { title, description: '', provider: 'codex', column, attachments: [], model: null })
    .id;
for (const name of ['practiceA', 'practiceB']) {
  const dir = join(root, name);
  execFileSync('git', ['init', '-q', dir]);
  const id = projectsDb.createProjectPath(dir).project!.project_id;
  ids[name] = id;
  create(id, 'Filtrer les notifications');
  create(id, 'Rechercher un titre');
  const source = create(id, 'Recherche sans accents', 'done');
  if (name === 'practiceA')
    writeFileSync(
      join(dir, '.maestro.json'),
      JSON.stringify({
        aiTest: true,
        mode: 'guided',
        rules: ['Tester en français.'],
        lessons: [
          {
            context: 'Recherche de titres',
            steps: 'Normaliser les accents.',
            pitfalls: 'Conserver le texte original.',
            checks: 'Tester été et ete.',
            sources: [source],
          },
        ],
      }),
    );
}
const app = express();
app.use(express.json());
app.use((req, res, next) => {
  if (req.headers.authorization !== 'Bearer practice-fixture') return res.sendStatus(401);
  const key = req.url.split('/')[4];
  if (!Object.hasOwn(ids, key) || !['practice', 'cards', 'review'].includes(req.path.split('/').at(-1) ?? ''))
    return res.sendStatus(404);
  req.url = req.url.replace(key, ids[key]);
  console.log(req.method, key, req.url.split('/').at(-1));
  if (req.method === 'POST' && req.url.endsWith('/practice')) {
    const before = JSON.parse(req.body.previous),
      after = JSON.parse(req.body.raw);
    console.log('SAVE', key, after.aiTest, after.mode);
    assert.deepEqual(before.lessons, after.lessons);
    assert.deepEqual(before.rules, after.rules);
    res.on('finish', async () => {
      if (res.statusCode !== 200) return;
      const card = create(ids[key], 'Vérifier la transition', 'todo');
      transitions.length = 0;
      await runner.startRun(card, { userId: null });
      for (let i = 0; i < 100 && kanbanDb.getCard(card)?.column_key !== 'review'; i++)
        await new Promise((r) => setTimeout(r, 20));
      assert.equal(kanbanDb.getCard(card)?.column_key, 'review');
      assert.equal(transitions.includes('ai_test'), after.aiTest);
      console.log('TRANSITIONS OK', key, transitions.join(' > '));
      kanbanDb.updateCard(card, { columnKey: 'done' });
    });
  }
  next();
});
app.use('/api/kanban', routes);
const handleError: ErrorRequestHandler = (e, _req, res, _next) => {
  res.status(e.statusCode || 500).json({ success: false, error: { message: e.message } });
};
app.use(handleError);
app.listen(48261, '127.0.0.1', () => console.log('READY', root));
