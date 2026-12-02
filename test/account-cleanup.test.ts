import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import pg from 'pg';

const testDatabase = process.env.TEST_DATABASE_URL;

test('account cleanup expires guest data and stale login sessions while preserving active and registered accounts', {
  skip: testDatabase ? false : 'Set TEST_DATABASE_URL to run the isolated PostgreSQL integration test.',
  timeout: 20_000,
}, async () => {
  assert.ok(testDatabase);
  const schema = 'study_cleanup_' + randomUUID().replaceAll('-', '');
  const database = new URL(testDatabase);
  database.searchParams.set('options', '-c search_path=' + schema);
  const previousDatabase = process.env.DATABASE_URL;
  const admin = new pg.Client({ connectionString: testDatabase });
  await admin.connect();
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    process.env.DATABASE_URL = database.toString();
    const { migrate, pool } = await import('../server/db.js');
    try {
      const { purgeExpiredAccounts } = await import('../server/account-cleanup.js');
      await migrate();
      const { rows: accounts } = await pool.query<{ id: string; name: string }>(`
        INSERT INTO users(email, password_hash, chatgpt_subject, name, created_at) VALUES
          (NULL, NULL, NULL, 'Expired guest', now() - interval '31 days'),
          (NULL, NULL, NULL, 'Guest without a session', now() - interval '31 days'),
          (NULL, NULL, NULL, 'Active guest', now() - interval '31 days'),
          (NULL, NULL, NULL, 'Recent guest', now() - interval '1 day'),
          ('registered@example.test', 'fixture-hash', NULL, 'Registered learner', now() - interval '31 days'),
          (NULL, NULL, 'fixture-subject', 'ChatGPT learner', now() - interval '31 days')
        RETURNING id, name`);
      const accountId = (name: string) => {
        const account = accounts.find((row) => row.name === name);
        assert.ok(account);
        return account.id;
      };
      const expiredGuest = accountId('Expired guest');
      const activeGuest = accountId('Active guest');
      const registeredLearner = accountId('Registered learner');
      const chatgptLearner = accountId('ChatGPT learner');
      await pool.query(`
        INSERT INTO login_sessions(token_hash, user_id, expires_at) VALUES
          ('expired-guest-session', $1, now() - interval '1 day'),
          ('active-guest-session', $2, now() + interval '1 day'),
          ('expired-registered-session', $3, now() - interval '1 day'),
          ('expired-chatgpt-session', $4, now() - interval '1 day')`,
      [expiredGuest, activeGuest, registeredLearner, chatgptLearner]);
      await pool.query(`
        INSERT INTO notes(user_id, title) VALUES
          ($1, 'Expired note'), ($2, 'Active note'), ($3, 'Registered note'), ($4, 'ChatGPT note')`,
      [expiredGuest, activeGuest, registeredLearner, chatgptLearner]);
      await pool.query(`
        INSERT INTO materials(user_id, name, mime_type, content)
        VALUES ($1, 'Expired material', 'text/plain', 'Preview text')`, [expiredGuest]);

      assert.deepEqual(await purgeExpiredAccounts(), { expiredSessions: 3, expiredGuests: 2 });
      assert.deepEqual(await purgeExpiredAccounts(), { expiredSessions: 0, expiredGuests: 0 });
      const { rows: users } = await pool.query('SELECT name FROM users ORDER BY name');
      assert.deepEqual(users.map(({ name }) => name), ['Active guest', 'ChatGPT learner', 'Recent guest', 'Registered learner']);
      const { rows: sessions } = await pool.query('SELECT token_hash FROM login_sessions');
      assert.deepEqual(sessions.map(({ token_hash }) => token_hash), ['active-guest-session']);
      const { rows: notes } = await pool.query('SELECT title FROM notes ORDER BY title');
      assert.deepEqual(notes.map(({ title }) => title), ['Active note', 'ChatGPT note', 'Registered note']);
      assert.equal((await pool.query('SELECT id FROM materials WHERE user_id=$1', [expiredGuest])).rowCount, 0);
    } finally {
      await pool.end();
    }
  } finally {
    if (previousDatabase === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousDatabase;
    try {
      await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
    } finally {
      await admin.end();
    }
  }
});
