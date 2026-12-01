import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import express, { type ErrorRequestHandler } from 'express';
import pg from 'pg';
import { artifactEditSchema } from '../shared/artifact-edit.js';
import { deferred } from './fixtures/deferred.js';

test('artifact edits reject empty collections and invalid original indices', () => {
  const base = { type: 'flashcards', title: 'Winter terms', revision: 0 };
  assert.equal(artifactEditSchema.safeParse({ ...base, cards: [] }).success, false);
  assert.equal(artifactEditSchema.safeParse({ ...base, cards: [{ front: 'Snow', back: 'Frozen precipitation', originalIndex: -1 }] }).success, false);
});

const testDatabase = process.env.TEST_DATABASE_URL;
test('deck and roadmap edits preserve progress through reordering and reject stale writes', {
  skip: testDatabase ? false : 'Set TEST_DATABASE_URL to run the isolated PostgreSQL integration test.',
  timeout: 20_000,
}, async () => {
  assert.ok(testDatabase);
  const schema = 'study_edit_test_' + randomUUID().replaceAll('-', '');
  const database = new URL(testDatabase);
  database.searchParams.set('options', '-c search_path=' + schema);
  const admin = new pg.Client({ connectionString: testDatabase });
  const previousDatabase = process.env.DATABASE_URL;
  await admin.connect();
  await admin.query('CREATE SCHEMA ' + schema);
  process.env.DATABASE_URL = database.toString();
  const { migrate, pool } = await import('../server/db.js');
  const { HttpError } = await import('../server/http.js');
  const { learningRoutes } = await import('../server/learning.js');
  const app = express();
  const olderPatchEntered = deferred();
  const allowOlderPatch = deferred();
  app.use(express.json());
  app.use(async (request, response, next) => {
    response.locals.account = { id: request.get('x-fixture-user'), settings: { memoryEnabled: false } };
    if (request.get('x-delay-state-patch')) {
      olderPatchEntered.resolve();
      await allowOlderPatch.promise;
    }
    next();
  });
  app.use(learningRoutes);
  const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error instanceof HttpError ? error.status : 500).json({ error: String(error) });
  };
  app.use(handleError);
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    await migrate();
    const { rows: [learner, outsider] } = await pool.query<{ id: string }>('INSERT INTO users (name) VALUES ($1),($2) RETURNING id', ['Learner fixture', 'Outsider fixture']);
    const { rows: [session] } = await pool.query<{ id: string }>(
      'INSERT INTO study_sessions (user_id,title,mode) VALUES ($1,$2,$3) RETURNING id', [learner.id, 'Study fixture', 'flashcards'],
    );
    const { rows: [message] } = await pool.query<{ id: string }>(
      'INSERT INTO messages (session_id,user_id,role,content) VALUES ($1,$2,$3,$4) RETURNING id',
      [session.id, learner.id, 'assistant', 'Learning activity fixture'],
    );
    const cards = [
      { front: 'Card A', back: 'First answer', concept: 'A' },
      { front: 'Card B', back: 'Second answer', concept: 'B' },
      { front: 'Card C', back: 'Third answer', concept: 'C' },
    ];
    const steps = [
      { title: 'Gather sources', description: 'Gather a reading list.', prerequisites: [] },
      { title: 'Assess evidence', description: 'Write a short evidence assessment.', prerequisites: ['Gather sources', 'Basic reading'] },
      { title: 'Review findings', description: 'Review the summary.' },
    ];
    const { rows: [deck, roadmap] } = await pool.query<{ id: string }>(`
      INSERT INTO artifacts (message_id,session_id,user_id,component,state)
      VALUES ($1,$2,$3,$4,$5),($1,$2,$3,$6,$7) RETURNING id`,
      [
        message.id, session.id, learner.id,
        { type: 'flashcards', title: 'Original deck', cards }, { index: 0, revealed: true },
        { type: 'roadmap', title: 'Original roadmap', steps }, { completed: [0, 1, 2], expanded: 1 },
      ],
    );
    async function request(path: string, body: object, status: number, method = 'PATCH', owner = learner.id, delay = false) {
      const response = await fetch(base + path, {
        method,
        headers: { 'Content-Type': 'application/json', 'x-fixture-user': owner, ...(delay ? { 'x-delay-state-patch': '1' } : {}) },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      assert.equal(response.status, status, JSON.stringify(data));
      return data;
    }

    const reviewPath = `/artifacts/${deck.id}/review`;
    await request(reviewPath, { cardIndex: 0, rating: 'good' }, 200, 'POST');
    const retainedReview = await request(reviewPath, { cardIndex: 1, rating: 'easy' }, 200, 'POST');
    await request(reviewPath, { cardIndex: 2, rating: 'hard' }, 200, 'POST');
    const editDeck = {
      type: 'flashcards', title: 'Updated deck', revision: 0,
      cards: [
        { ...cards[1], originalIndex: 1 },
        { ...cards[0], originalIndex: 0, back: 'New first answer' },
        { front: 'Fresh question', back: 'Fresh answer' },
      ],
    };
    const deckPath = `/artifacts/${deck.id}/content`;
    await request(deckPath, editDeck, 404, 'PATCH', outsider.id);
    await request(deckPath, { ...editDeck, cards: [editDeck.cards[0], editDeck.cards[0]] }, 422);
    const editedDeck = await request(deckPath, editDeck, 200);
    assert.equal(editedDeck.component.title, 'Updated deck');
    assert.deepEqual(editedDeck.component.cards.map((card: { front: string }) => card.front), ['Card B', 'Card A', 'Fresh question']);
    assert.equal(editedDeck.state.contentRevision, 1);
    assert.equal(editedDeck.stateVersion, 4);
    assert.equal(editedDeck.state.index, 1);
    assert.equal(editedDeck.state.revealed, false);
    assert.deepEqual(editedDeck.state.schedule, { 0: { interval: retainedReview.interval, dueAt: retainedReview.dueAt } });
    const saved = await pool.query('SELECT card_index,last_rating FROM card_reviews WHERE artifact_id=$1', [deck.id]);
    assert.deepEqual(saved.rows, [{ card_index: 0, last_rating: 'easy' }]);
    await request(deckPath, editDeck, 409);
    await request(reviewPath, { cardIndex: 0, rating: 'again', revision: 0 }, 409, 'POST');
    const staleDeck = await request(`/artifacts/${deck.id}`, { state: { index: 0 }, revision: 0, stateVersion: 0 }, 409);
    assert.equal(staleDeck.code, 'artifact_state_conflict');
    assert.equal(staleDeck.artifact.stateVersion, editedDeck.stateVersion);
    const savedDeck = await request(`/artifacts/${deck.id}`, { state: { index: 0 }, revision: 1, stateVersion: editedDeck.stateVersion }, 200);
    assert.equal(savedDeck.stateVersion, 5);

    const roadmapPath = `/artifacts/${roadmap.id}`;
    assert.deepEqual((await pool.query('SELECT state_version FROM artifacts WHERE id=$1', [roadmap.id])).rows, [{ state_version: 0 }]);
    const older = request(roadmapPath, { state: { completed: [0] }, stateVersion: 0 }, 409, 'PATCH', learner.id, true);
    await olderPatchEntered.promise;
    const newer = await request(roadmapPath, { state: { completed: [0, 1] }, stateVersion: 0 }, 200);
    allowOlderPatch.resolve();
    const conflict = await older;
    assert.equal(conflict.code, 'artifact_state_conflict');
    assert.equal(conflict.artifact.stateVersion, 1);
    assert.deepEqual(conflict.artifact.state.completed, [0, 1]);
    const outsiderPatch = await request(roadmapPath, { state: { completed: [] }, stateVersion: 1 }, 404, 'PATCH', outsider.id);
    assert.equal(outsiderPatch.artifact, undefined);

    // Separate tabs are allowed to submit concurrently. Only one write may consume a version.
    const saveProgress = (state: object) => fetch(base + roadmapPath, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-fixture-user': learner.id },
      body: JSON.stringify({ state, stateVersion: newer.stateVersion }),
    });
    const attempts = await Promise.all([saveProgress({ completed: [0, 1, 2] }), saveProgress({ completed: [] })]);
    assert.deepEqual(attempts.map(response => response.status).sort(), [200, 409]);
    const [winner, loser] = await Promise.all(attempts.map(async response => ({
      status: response.status, data: await response.json(),
    }))).then(results => [results.find(result => result.status === 200)!, results.find(result => result.status === 409)!]);
    assert.deepEqual(winner.data, loser.data.artifact);
    const { rows: [persisted] } = await pool.query('SELECT state_version, state FROM artifacts WHERE id=$1', [roadmap.id]);
    assert.equal(persisted.state_version, 2);
    assert.deepEqual(persisted.state.completed, winner.data.state.completed);
    await request(roadmapPath, { state: { completed: [0, 1, 2] }, stateVersion: persisted.state_version }, 200);

    const editedPlan = await request(`/artifacts/${roadmap.id}/content`, {
      type: 'roadmap', title: 'Updated roadmap', revision: 0,
      steps: [
        { ...steps[1], originalIndex: 1, minutes: 45 },
        { ...steps[0], originalIndex: 0, title: 'Find source material' },
        { ...steps[2], originalIndex: 2, description: 'Rewrite the summary for a new audience.' },
        { title: 'Summarize', description: 'Write the final summary.' },
      ],
    }, 200);
    assert.equal(editedPlan.component.title, 'Updated roadmap');
    assert.deepEqual(editedPlan.component.steps[0].prerequisites, ['Find source material', 'Basic reading']);
    assert.deepEqual(editedPlan.state.completed, [0, 1]);
    assert.equal(editedPlan.state.expanded, 0);
    assert.equal(editedPlan.state.contentRevision, 1);
    assert.equal(editedPlan.stateVersion, 4);
    const staleMilestone = await request(roadmapPath, { state: { completed: [] }, revision: 0, stateVersion: 3 }, 409);
    assert.equal(staleMilestone.artifact.state.contentRevision, 1);
    assert.deepEqual(staleMilestone.artifact.state.completed, [0, 1]);

    // Simulate upgrading a populated pre-version database, then run the startup migration twice.
    await pool.query(`DROP TABLE study_ai_schema_revision;
      DROP TRIGGER artifact_state_version ON artifacts;
      ALTER TABLE artifacts DROP COLUMN state_version`);
    await migrate();
    await migrate();
    const { rows: [migrated] } = await pool.query('SELECT state_version, state FROM artifacts WHERE id=$1', [roadmap.id]);
    assert.equal(migrated.state_version, 0);
    assert.deepEqual(migrated.state, editedPlan.state);
    const afterMigration = await request(roadmapPath, { state: { completed: [] }, revision: 1, stateVersion: 0 }, 200);
    assert.equal(afterMigration.stateVersion, 1);
    assert.deepEqual(afterMigration.state.completed, []);
  } finally {
    allowOlderPatch.resolve();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.end();
    if (previousDatabase === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabase;
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  }
});
