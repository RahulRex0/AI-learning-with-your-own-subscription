import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import pg from 'pg';
import { learningMemoryEnabled, recordAssessment, resolveConcept } from '../server/learning.js';

const testDatabase = process.env.TEST_DATABASE_URL;
test('skill mastery requires distinct independent evidence and a fresh, due delayed check', {
  skip: testDatabase ? false : 'Set TEST_DATABASE_URL to run the isolated PostgreSQL integration test.',
  timeout: 15_000,
}, async () => {
  const schema = 'mastery_test_' + randomUUID().replaceAll('-', '');
  const database = new pg.Pool({ connectionString: testDatabase });
  const db = await database.connect();
  try {
    await db.query('BEGIN');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path = ${schema}`);
    await db.query(await readFile(new URL('../server/schema.sql', import.meta.url), 'utf8'));
    const { rows: [user, outsider] } = await db.query<{ id: string }>(
      "INSERT INTO users(name) VALUES('Learner'),('Outsider') RETURNING id",
    );
    assert.equal(await learningMemoryEnabled(db, user.id), true);
    await db.query("UPDATE users SET settings=jsonb_build_object('memoryEnabled',false) WHERE id=$1", [user.id]);
    assert.equal(await learningMemoryEnabled(db, user.id), false);
    assert.equal(await learningMemoryEnabled(db, outsider.id), true);
    assert.equal(await learningMemoryEnabled(db, randomUUID()), false);
    await db.query("UPDATE users SET settings='{}' WHERE id=$1", [user.id]);
    const { rows: [project] } = await db.query<{ id: string }>(
      "INSERT INTO projects(user_id,title) VALUES($1,'Algorithms') RETURNING id", [user.id],
    );
    const concept = 'Loop invariant';
    const skill = await resolveConcept(db, user.id, project.id, concept);
    assert.equal(await resolveConcept(db, user.id, project.id, ' LOOP   INVARIANT '), skill);
    assert.equal(await resolveConcept(db, user.id, project.id, 'Invariant in loops', skill), skill);
    assert.notEqual(await resolveConcept(db, user.id, null, concept, skill), skill);
    assert.notEqual(await resolveConcept(db, outsider.id, null, concept, skill), skill);

    const progress = async () => (await db.query<{
      status: string; cycle: number; due: Date | null; evidence: number; mastery: number;
    }>(`SELECT mastery_status AS status,mastery_cycle AS cycle,verification_due_at AS due,
      evidence_count AS evidence,mastery FROM concepts WHERE id=$1`, [skill])).rows[0];
    const makeDue = async () => (await db.query<{ due: Date }>(
      "UPDATE concepts SET verification_due_at=now()-interval '1 day' WHERE id=$1 RETURNING verification_due_at AS due",
      [skill],
    )).rows[0].due.toISOString();
    type Evidence = NonNullable<Parameters<typeof recordAssessment>[6]>;
    const grade = (purpose: Evidence['purpose'], question: string, options: Partial<Evidence> = {},
      sourceId = randomUUID()) => recordAssessment(db, user.id, project.id, 'quiz', sourceId,
      { concept: 'Generated alias', score: options.outcome === 'incorrect' ? 25 : 95 },
      { conceptId: skill, purpose, question, outcome: 'independent', attempts: 1, hintCount: 0, ...options });

    await recordAssessment(db, user.id, project.id, 'card', randomUUID(), { concept, score: 90 });
    assert.deepEqual(await progress(), { status: 'unassessed', cycle: 0, due: null, evidence: 1, mastery: 0 });

    await grade('diagnostic', 'Why is the running total valid?', { hintCount: 1 });
    const { rows: [assisted] } = await db.query(
      'SELECT outcome,hint_count FROM concept_evidence WHERE concept_id=$1 AND purpose=$2',
      [skill, 'diagnostic'],
    );
    assert.deepEqual(assisted, { outcome: 'supported', hint_count: 1 });
    await grade('practice', 'What holds before each loop iteration?');
    await grade('transfer', ' WHAT holds before each loop iteration ');
    assert.equal((await progress()).status, 'practicing');

    const transferId = randomUUID();
    await grade('transfer', 'What is invariant while inserting a value into a sorted prefix?', {}, transferId);
    const provisional = await progress();
    assert.equal(provisional.status, 'provisional');
    assert.ok(provisional.due && provisional.due.getTime() > Date.now());
    await grade('transfer', 'Another question with the same artifact ID', {}, transferId);
    assert.deepEqual(await progress(), provisional);
    await recordAssessment(db, user.id, project.id, 'card', randomUUID(), { concept, score: 20 });
    assert.deepEqual(await progress(), { ...provisional, evidence: provisional.evidence + 1 });

    const firstDue = provisional.due.toISOString();
    await grade('delayed', 'What boundary stays valid in partitioning?', { verificationDueAt: firstDue });
    assert.equal((await progress()).status, 'provisional');
    const due = await makeDue();
    await grade('delayed', 'What cannot change during sorting?', { verificationDueAt: firstDue, outcome: 'incorrect' });
    assert.equal((await progress()).status, 'provisional');
    await grade('delayed', 'What holds before each loop iteration?', { verificationDueAt: due });
    assert.equal((await progress()).status, 'provisional');

    const { rows: [previousSession] } = await db.query<{ id: string }>(
      "INSERT INTO study_sessions(user_id,project_id,mode,title) VALUES($1,$2,'adaptive','Previous lesson') RETURNING id",
      [user.id, project.id],
    );
    const { rows: [previousMessage] } = await db.query<{ id: string }>(
      "INSERT INTO messages(session_id,user_id,role,content) VALUES($1,$2,'assistant','Try this.') RETURNING id",
      [previousSession.id, user.id],
    );
    await db.query(
      'INSERT INTO artifacts(message_id,session_id,user_id,component,state) VALUES($1,$2,$3,$4,$5)',
      [previousMessage.id, previousSession.id, user.id,
        { type: 'quiz', title: 'Partitioning', options: [], explanation: 'It still belongs to the unpartitioned range.',
          question: '   What is known about the first element before partitioning?  ' },
        { done: true, quizOutcome: 'revealed', adaptive: { conceptId: skill, purpose: 'practice' } }],
    );
    await grade('delayed', 'WHAT is known about the first element before partitioning', { verificationDueAt: due });
    assert.equal((await progress()).status, 'provisional', 'A previously revealed answer cannot certify retention.');

    await grade('delayed', 'Which part of a streaming maximum is always known?', { verificationDueAt: due });
    const verified = await progress();
    assert.equal(verified.status, 'verified');
    assert.ok(verified.due && verified.due.getTime() > provisional.due.getTime());

    const repeatDue = await makeDue();
    await grade('delayed', 'When is the prefix known to be sorted?', {
      outcome: 'incorrect', verificationDueAt: repeatDue, missedCriterion: 'Specify when the invariant holds.',
    });
    const reopened = await progress();
    assert.equal(reopened.status, 'practicing');
    assert.equal(reopened.due, null);
    assert.equal(reopened.cycle, 1);
    const { rows: [gap] } = await db.query(
      "SELECT missed_criterion FROM concept_evidence WHERE concept_id=$1 AND missed_criterion IS NOT NULL",
      [skill],
    );
    assert.equal(gap.missed_criterion, 'Specify when the invariant holds.');
    await grade('transfer', 'Which index range is still searchable?');
    assert.equal((await progress()).status, 'practicing');
    await grade('practice', 'What is already counted before processing an entry?');
    assert.equal((await progress()).status, 'provisional');
  } finally {
    await db.query('ROLLBACK').catch(() => {});
    db.release();
    await database.end();
  }
});
