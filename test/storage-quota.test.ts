import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import pg from 'pg';

const databaseUrl = process.env.TEST_DATABASE_URL;
test('PostgreSQL storage quota preserves existing study data and serializes admissions', {
  skip: databaseUrl ? false : 'Set TEST_DATABASE_URL to run the isolated PostgreSQL integration test.',
  timeout: 15_000,
}, async () => {
  const schemaSql = await readFile(new URL('../server/schema.sql', import.meta.url), 'utf8');
  const migrationStart = schemaSql.indexOf('-- Durable study storage quotas.');
  assert.ok(migrationStart > 0);

  const schema = 'study_quota_test_' + randomUUID().replaceAll('-', '');
  const clients = Array.from({ length: 3 }, () => new pg.Client({ connectionString: databaseUrl }));
  const [admin, first, second] = clients;
  await Promise.all(clients.map(client => client.connect()));
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    await Promise.all(clients.map(client => client.query('SET search_path = ' + schema)));
    await admin.query(schemaSql.slice(0, migrationStart));

    const userId = randomUUID();
    const sessionId = randomUUID();
    const existingNoteId = randomUUID();
    const noteTitle = 'Café';
    const noteBody = '🌿';
    const turnResult = '{"notice": "Ω"}';
    await admin.query('INSERT INTO users(id) VALUES($1)', [userId]);
    await admin.query("INSERT INTO study_sessions(id,user_id,title,mode) VALUES($1,$2,'Study','adaptive')", [sessionId, userId]);
    await admin.query('INSERT INTO conversation_turns(session_id,request_id,result) VALUES($1,$2,$3)', [sessionId, randomUUID(), turnResult]);
    await admin.query('INSERT INTO notes(id,user_id,title,content) VALUES($1,$2,$3,$4)', [existingNoteId, userId, noteTitle, noteBody]);

    async function migrate() {
      await admin.query('BEGIN');
      await admin.query('SELECT pg_advisory_xact_lock(78520930)');
      await admin.query(schemaSql);
      await admin.query('COMMIT');
    }
    await migrate();
    await migrate();

    async function usage() {
      const { rows } = await admin.query(`SELECT account_id, used_rows::integer AS rows, used_bytes::integer AS bytes
        FROM storage_quota_usage WHERE scope='study' ORDER BY account_id NULLS FIRST`);
      return rows;
    }
    const baselineBytes = Buffer.byteLength('Studyadaptive' + noteTitle + noteBody + turnResult);
    assert.deepEqual(await usage(), [
      { account_id: null, rows: 3, bytes: baselineBytes },
      { account_id: userId, rows: 3, bytes: baselineBytes },
    ]);
    assert.equal((await admin.query('SELECT user_id FROM conversation_turns')).rows[0].user_id, userId);

    await admin.query('UPDATE storage_quota_limits SET account_rows=4');
    const insertNote = "INSERT INTO notes(user_id,title,content) VALUES($1,'Ordinary note','A sample')";
    const { rows: [{ pid }] } = await second.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await first.query('BEGIN');
    await first.query(insertNote, [userId]);
    const pending = second.query(insertNote, [userId]).then(() => null, (error: unknown) => error);

    // Ensure the second worker is waiting on the same quota lock before committing.
    let waiting = false;
    for (let check = 0; check < 50 && !waiting; check++) {
      const { rows: [state] } = await admin.query<{ waiting: boolean }>(
        'SELECT cardinality(pg_blocking_pids($1)) > 0 AS waiting', [pid],
      );
      waiting = state.waiting;
      if (!waiting) await setTimeout(10);
    }
    await first.query('COMMIT');
    assert.equal(waiting, true);
    const rejection = await pending;
    assert.ok(rejection instanceof pg.DatabaseError);
    assert.equal(rejection.code, 'P5101');

    const afterAdmission = await usage();
    assert.equal(afterAdmission[0].rows, 4);
    assert.equal(afterAdmission[1].rows, 4);
    await admin.query('UPDATE storage_quota_limits SET instance_rows=4, account_bytes=0, instance_accounts=1');
    await assert.rejects(admin.query(insertNote, [userId]), { code: 'P5102' });
    await assert.rejects(admin.query('INSERT INTO users DEFAULT VALUES'), { code: 'P5103' });
    await assert.rejects(admin.query("UPDATE notes SET content='A longer note' WHERE id=$1", [existingNoteId]), { code: 'P5101' });
    await admin.query('INSERT INTO notes(id,user_id,title,content) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
      [existingNoteId, userId, noteTitle, noteBody]);
    assert.deepEqual(await usage(), afterAdmission);

    await admin.query("UPDATE notes SET content='' WHERE id=$1", [existingNoteId]);
    assert.equal((await usage())[1].bytes, afterAdmission[1].bytes - Buffer.byteLength(noteBody));
    await admin.query('SET search_path = public');
    await admin.query('DELETE FROM ' + schema + '.users WHERE id=$1', [userId]);
    await admin.query('SET search_path = ' + schema);
    assert.deepEqual(await usage(), [{ account_id: null, rows: 0, bytes: 0 }]);
  } finally {
    await Promise.allSettled([admin.query('ROLLBACK'), first.query('ROLLBACK')]);
    await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    await Promise.all(clients.map(client => client.end()));
  }
});
