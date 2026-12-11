import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import test from 'node:test';
import pg from 'pg';

const databaseUrl = process.env.TEST_DATABASE_URL;

test('API startup reports a port collision and exits with an error', { skip: !databaseUrl, timeout: 10_000 }, async (t) => {
  const schema = 'startup_test_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: databaseUrl });
  t.after(async () => {
    try { await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await admin.end(); }
  });
  await admin.query('CREATE SCHEMA ' + schema);
  const database = new URL(databaseUrl!);
  database.searchParams.set('options', '-c search_path=' + schema);

  const reservation = createServer().listen(0, '127.0.0.1');
  t.after(() => new Promise<void>(resolve => reservation.close(() => resolve())));
  await once(reservation, 'listening');
  const address = reservation.address();
  assert.ok(address && typeof address === 'object');

  const api = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    env: { ...process.env, DATABASE_URL: database.href, HOST: '127.0.0.1', PORT: String(address.port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(api, 'close');
  t.after(async () => {
    if (api.exitCode === null && api.signalCode === null) api.kill();
    await exited;
  });
  let stdout = '';
  let stderr = '';
  api.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  api.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const [code] = await exited;
  assert.doesNotMatch(stdout, /Study AI listening/);
  assert.match(stderr, /EADDRINUSE/);
  assert.equal(code, 1);
});
