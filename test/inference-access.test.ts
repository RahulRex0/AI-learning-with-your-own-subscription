import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import express, { type ErrorRequestHandler } from 'express';
import pg from 'pg';
import { deferred } from './fixtures/deferred.js';

const testDatabase = process.env.TEST_DATABASE_URL;

test('public inference authorizes accounts and coordinates usage in PostgreSQL', {
  skip: testDatabase ? false : 'Set TEST_DATABASE_URL to run the isolated PostgreSQL integration test.',
  timeout: 30_000,
}, async (t) => {
  assert.ok(testDatabase);
  const schema = 'study_inference_' + randomUUID().replaceAll('-', '');
  const database = new URL(testDatabase);
  database.searchParams.set('options', '-c search_path=' + schema);
  const admin = new pg.Client({ connectionString: testDatabase });
  const config = {
    DATABASE_URL: database.toString(),
    OPENAI_API_KEY: 'operator-fixture-key',
    OPENAI_COMPATIBLE_BASE_URL: 'https://fixture-endpoint.example.test/v1',
    OLLAMA_BASE_URL: 'http://127.0.0.1:34123/v1',
    OLLAMA_MODEL: 'fixture-ollama',
    OLLAMA_API_KEY: '',
    STUDY_TRUSTED_LOCAL_INFERENCE: 'false',
    HOST: '127.0.0.1',
    WEB_HOST: '127.0.0.1',
    WEB_PORT: '5173',
    TRUST_PROXY_HOPS: '0',
    APP_ORIGIN: '',
    STUDY_ALLOW_GUESTS: 'false',
    STUDY_INFERENCE_ACCOUNT_DAILY_REQUESTS: '40',
    STUDY_INFERENCE_ACCOUNT_DAILY_TOKENS: '500000',
    STUDY_INFERENCE_GLOBAL_DAILY_REQUESTS: '400',
    STUDY_INFERENCE_GLOBAL_DAILY_TOKENS: '4000000',
    STUDY_INFERENCE_ACCOUNT_CONCURRENCY: '2',
    STUDY_INFERENCE_GLOBAL_CONCURRENCY: '8',
  };
  const previous = Object.fromEntries(Object.keys(config).map(key => [key, process.env[key]]));
  Object.assign(process.env, config);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  await admin.connect();
  await admin.query('CREATE SCHEMA ' + schema);

  const { migrate, pool } = await import('../server/db.js');
  const { createGuest, register, requireAccount } = await import('../server/auth.js');
  const { HttpError } = await import('../server/http.js');
  const { generate, ProviderError, resolveProvider } = await import('../server/providers.js');
  const { assertInferenceAllowed, reserveInference } = await import('../server/inference-access.js');
  const { workspaceEntry, workspaceRoutes } = await import('../server/workspace.js');
  const { conversationRoutes } = await import('../server/conversation.js');
  const instance = { id: 'openai', model: 'gpt-6-luna', credentialSource: 'instance' } as const;
  const credentialHeaders: string[] = [];
  const compatibleRequests: Array<{ key: string | null; body: Record<string, unknown> }> = [];
  const originalFetch = globalThis.fetch;
  let holdUntilAbort: (() => void) | undefined;
  let failTransport = false;
  const transport = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === 'fixture-endpoint.example.test') {
      compatibleRequests.push({
        key: new Headers(options?.headers).get('authorization'),
        body: JSON.parse(options?.body?.toString() ?? '{}'),
      });
      return Response.json({ choices: [{ message: { content: '{"text":"Compatible fixture."}' }, finish_reason: 'stop' }] });
    }
    assert.equal(url.hostname, 'api.openai.com', 'The fixture blocks unmocked external requests.');
    const auth = new Headers(options?.headers).get('authorization') ?? '';
    credentialHeaders.push(auth);
    if (holdUntilAbort) {
      holdUntilAbort();
      await new Promise<void>((_, reject) => {
        const signal = options?.signal;
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    if (auth === 'Bearer rejected-fixture-key') return new Response('', { status: 401 });
    if (failTransport) return new Response('', { status: 503 });
    if (url.pathname.endsWith('/models')) return Response.json({ data: [{ id: instance.model }] });
    assert.match(url.pathname, /\/chat\/completions$/u);
    return Response.json({
      choices: [{ message: { content: '{"text":"A fixture explanation.","activity":"learning","components":[]}' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 20, completion_tokens: 14, total_tokens: 34 },
    });
  });
  const app = express();
  app.use(express.json());
  app.post('/register', register);
  app.post('/guest', createGuest);
  app.use(workspaceEntry);
  app.use(requireAccount, workspaceRoutes, conversationRoutes);
  const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error instanceof HttpError || error instanceof ProviderError ? error.status : 500)
      .json({ error: error.message, code: error instanceof ProviderError ? error.category : error.code });
  };
  app.use(handleError);
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const root = 'http://127.0.0.1:' + address.port;
    const request = (path: string, cookie?: string, payload?: object) => originalFetch(root + path, {
      method: payload ? 'POST' : 'GET',
      headers: {
        ...(cookie ? { cookie } : {}),
      ...(payload ? { 'content-type': 'application/json', origin: root } : {}),
      },
      body: payload ? JSON.stringify(payload) : undefined,
    });
    const cookieOf = (response: Response) => {
      const value = response.headers.get('set-cookie')?.split(';')[0];
      assert.ok(value);
      return value;
    };
    const registerAccount = async (email: string) => {
      const registration = await request('/register', undefined, { email, password: 'only-for-this-fixture' });
      assert.equal(registration.status, 201);
      return { id: (await registration.json()).id as string, cookie: cookieOf(registration) };
    };
    const createSession = async (cookie: string) => {
      const res = await request('/sessions', cookie, { mode: 'personal' });
      assert.equal(res.status, 201);
      return (await res.json()).id as string;
    };
    const turn = (cookie: string, session: string, provider: object) => request('/sessions/' + session + '/messages', cookie, {
      requestId: randomUUID(), content: 'Explain a list in Python.', provider, consent: true,
    });
    const denied = async (response: Response) => {
      assert.equal(response.status, 403);
      assert.equal((await response.json()).code, 'inference_not_authorized');
    };
    await migrate();
    await migrate();
    const signedOut = await request('/workspace');
    assert.equal(signedOut.status, 401);
    assert.equal((await signedOut.json()).code, 'workspace_signed_out');
    assert.equal((await request('/guest', undefined, {})).status, 403);
    process.env.STUDY_ALLOW_GUESTS = 'true';
    const guestCookie = cookieOf(await request('/guest', undefined, {}));
    const workspace = await request('/workspace', guestCookie);
    const guest = await workspace.json();
    assert.equal(guest.user.isGuest, true);
    assert.equal(guest.providers.find(({ id }: { id: string }) => id === 'openai').enabled, false);
    assert.equal(guest.providers.find(({ id }: { id: string }) => id === 'ollama').enabled, false);
    const guestSession = await createSession(guestCookie);
    const owner = await registerAccount('owner@example.test');
    const other = await registerAccount('other@example.test');
    const ownerSession = await createSession(owner.cookie);

    await t.test('a guest cookie, registration, and caller choices cannot spend shared funds', async () => {
      await denied(await turn(guestCookie, guestSession, instance));
      await denied(await request('/providers/openai/models', guestCookie, { credentialSource: 'instance' }));
      await denied(await request('/providers/compatible/models', guestCookie, { credentialSource: 'user', apiKey: 'irrelevant-fixture-key' }));
      await denied(await request('/providers/ollama/models', guestCookie, {}));
      await denied(await turn(guestCookie, guestSession, { id: 'ollama', model: 'fixture-ollama' }));
      await denied(await turn(owner.cookie, ownerSession, instance));
      assert.equal(transport.mock.callCount(), 0);
      await pool.query('INSERT INTO shared_inference_grants(user_id) VALUES($1),($2),($3)', [owner.id, other.id, guest.user.id]);
      await denied(await turn(guestCookie, guestSession, instance));
      const allowed = await turn(owner.cookie, ownerSession, instance);
      assert.equal(allowed.status, 200);
      assert.match(await allowed.text(), /"type":"done"/u);
      const models = await request('/providers/openai/models', owner.cookie, { credentialSource: 'instance' });
      assert.deepEqual(await models.json(), { models: [instance.model] });
      assert.deepEqual(credentialHeaders, ['Bearer operator-fixture-key', 'Bearer operator-fixture-key']);
      assert.equal(compatibleRequests.length, 0);
      const { rows } = await pool.query('SELECT account_id,tokens,released_at FROM shared_inference_usage');
      assert.equal(rows.length, 1);
      assert.equal(rows[0].account_id, owner.id);
      assert.equal(rows[0].tokens, '34');
      assert.ok(rows[0].released_at);
    });

    await t.test('a learner key is isolated from the operator key and never replaced by it', async () => {
      const before = credentialHeaders.length;
      const personal = { ...instance, credentialSource: 'user', apiKey: 'learner-fixture-key' };
      const allowed = await turn(guestCookie, guestSession, personal);
      assert.match(await allowed.text(), /"type":"done"/u);
      const rejected = await turn(owner.cookie, ownerSession, { ...personal, apiKey: 'rejected-fixture-key' });
      assert.match(await rejected.text(), /"type":"error"/u);
      for (const credentialSource of ['user', undefined]) {
        const missing = await turn(owner.cookie, ownerSession, { ...instance, credentialSource });
        assert.ok(missing.status >= 400, 'A missing key should fail before the stream starts.');
        await missing.text();
      }
      assert.deepEqual(credentialHeaders.slice(before), ['Bearer learner-fixture-key', 'Bearer rejected-fixture-key']);
      assert.equal((await pool.query('SELECT 1 FROM shared_inference_usage')).rowCount, 1);
    });

    await t.test('an approved learner can supply a key to an operator-controlled compatible endpoint', async () => {
      const source = resolveProvider({
        id: 'compatible', model: 'fixture-model', credentialSource: 'user', apiKey: 'separate-fixture-key',
      }, owner.id);
      const result = await generate(source, 'Give concise answers.', [{ role: 'user', content: 'A fixture.' }], undefined, undefined, {
        responseSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } } },
      });
      assert.match(result.text, /Compatible fixture/u);
      assert.equal(compatibleRequests.length, 1);
      assert.equal(compatibleRequests[0].key, 'Bearer separate-fixture-key');
      assert.equal(compatibleRequests[0].body.response_format, undefined);
      assert.equal((await pool.query('SELECT 1 FROM shared_inference_usage WHERE account_id=$1', [owner.id])).rowCount, 2);
    });

    await t.test('concurrent reservations share token, request, and concurrency limits', async () => {
      const source = resolveProvider(instance, owner.id);
      const separate = resolveProvider(instance, other.id);
      await pool.query('DELETE FROM shared_inference_usage');
      process.env.STUDY_INFERENCE_GLOBAL_DAILY_TOKENS = '100';
      const attempts = await Promise.allSettled([reserveInference(source, 75), reserveInference(separate, 75)]);
      const admitted = attempts.filter(result => result.status === 'fulfilled');
      assert.equal(admitted.length, 1);
      const denied = attempts.find(result => result.status === 'rejected');
      assert.equal(denied?.reason.code, 'usage_limit_exceeded');
      await admitted[0].value({ totalTokens: 20 });
      process.env.STUDY_INFERENCE_GLOBAL_CONCURRENCY = '1';
      process.env.STUDY_INFERENCE_GLOBAL_DAILY_REQUESTS = '2';
      const release = await reserveInference(source, 75);
      await assert.rejects(() => reserveInference(separate, 1), { code: 'usage_limit_exceeded' });
      await release();
      await assert.rejects(() => reserveInference(separate, 1), { code: 'usage_limit_exceeded' });
      const { rows } = await pool.query('SELECT tokens,released_at FROM shared_inference_usage ORDER BY tokens');
      assert.deepEqual(rows.map(row => row.tokens), ['20', '75']);
      assert.ok(rows.every(row => row.released_at));
      await pool.query('DELETE FROM shared_inference_usage');
      process.env.STUDY_INFERENCE_GLOBAL_DAILY_REQUESTS = '10';
      process.env.STUDY_INFERENCE_ACCOUNT_DAILY_REQUESTS = '1';
      process.env.STUDY_INFERENCE_ACCOUNT_DAILY_TOKENS = '40';
      await assert.rejects(() => reserveInference(source, 41), { code: 'usage_limit_exceeded' });
      const active = await reserveInference(source, 40);
      await assert.rejects(() => reserveInference(separate, 1), { code: 'usage_limit_exceeded', message: /busy/u });
      await active();
      await assert.rejects(() => reserveInference(source, 1), { code: 'usage_limit_exceeded' });
      await (await reserveInference(separate, 1))();
    });

    await t.test('failed and aborted transport and expired leases release slots', async () => {
      await pool.query('DELETE FROM shared_inference_usage');
      process.env.STUDY_INFERENCE_ACCOUNT_DAILY_TOKENS = '500000';
      process.env.STUDY_INFERENCE_ACCOUNT_DAILY_REQUESTS = '4';
      process.env.STUDY_INFERENCE_GLOBAL_DAILY_TOKENS = '4000000';
      const source = resolveProvider(instance, owner.id);
      const messages = [{ role: 'user' as const, content: 'A fixture.' }];
      failTransport = true;
      await assert.rejects(() => generate(source, 'Give concise answers.', messages), { category: 'provider_error' });
      failTransport = false;
      const controller = new AbortController();
      const started = deferred();
      holdUntilAbort = started.resolve;
      const generation = generate(source, 'Give concise answers.', messages, undefined, controller.signal);
      const rejected = assert.rejects(generation, { category: 'provider_cancelled' });
      await started.promise;
      controller.abort();
      await rejected;
      holdUntilAbort = undefined;
      const { rows: settled } = await pool.query('SELECT tokens,released_at FROM shared_inference_usage');
      assert.equal(settled.length, 2);
      assert.ok(settled.every(row => row.released_at && Number(row.tokens) > 0));
      await pool.query('TRUNCATE shared_inference_usage');
      await pool.query(`INSERT INTO shared_inference_usage(account_id,usage_day,tokens,expires_at)
        VALUES($1,(clock_timestamp() AT TIME ZONE 'UTC')::date,50,clock_timestamp() - interval '1 second')`, [other.id]);
      await (await reserveInference(source, 40))();
      const preAbort = AbortSignal.abort();
      await assert.rejects(() => reserveInference(source, 1, preAbort), { name: 'AbortError' });
      assert.equal((await pool.query('SELECT 1 FROM shared_inference_usage')).rowCount, 2);
    });

    await t.test('an account needs a grant for loopback inference unless the native installation opted in', async () => {
      await pool.query('TRUNCATE shared_inference_usage');
      const loopback = { id: 'ollama', model: 'fixture-ollama' } as const;
      const guestRuntime = resolveProvider(loopback, guest.user.id);
      const ownerRuntime = resolveProvider(loopback, owner.id);
      await assert.rejects(() => assertInferenceAllowed(guestRuntime), { code: 'inference_not_authorized' });
      await (await reserveInference(ownerRuntime, 40))({ totalTokens: 10 });
      const source = resolveProvider(instance);
      await assertInferenceAllowed(resolveProvider(loopback));
      await assert.rejects(() => assertInferenceAllowed(source), { code: 'inference_not_authorized' });
      process.env.STUDY_TRUSTED_LOCAL_INFERENCE = 'true';
      await (await reserveInference(guestRuntime, 40))({ totalTokens: 10 });
      await (await reserveInference(source, 40))({ totalTokens: 10 });
      assert.equal((await pool.query('SELECT 1 FROM shared_inference_usage')).rowCount, 2);
      process.env.APP_ORIGIN = 'https://public.example.test';
      await assert.rejects(() => assertInferenceAllowed(guestRuntime), { code: 'inference_not_authorized' });
      await assert.rejects(() => assertInferenceAllowed(source), { code: 'inference_not_authorized' });
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await pool.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  }
});

test('trusted inference parses server configuration and recognizes shared sources', async () => {
  const { trustedLocalInference, usesSharedInference } = await import('../server/inference-access.js');
  const local = { STUDY_TRUSTED_LOCAL_INFERENCE: 'true' };
  assert.equal(trustedLocalInference({}), false);
  assert.equal(trustedLocalInference(local), true);
  assert.equal(trustedLocalInference({ ...local, APP_ORIGIN: 'http://127.0.0.1:3333', WEB_PORT: '3333' }), true);
  assert.equal(trustedLocalInference({ ...local, APP_ORIGIN: 'https://public.example.test' }), false);
  assert.equal(trustedLocalInference({ ...local, TRUST_PROXY_HOPS: '1' }), false);
  assert.equal(trustedLocalInference({ ...local, WEB_HOST: '0.0.0.0' }), false);
  assert.equal(usesSharedInference({ funding: 'local' }), false);
  assert.equal(usesSharedInference({ funding: 'local', key: 'fixture' }), true);
  assert.equal(usesSharedInference({ funding: 'local', accountId: 'fixture-account' }, {}), true);
  assert.equal(usesSharedInference({ funding: 'local', accountId: 'fixture-account' }, local), false);
  assert.equal(usesSharedInference({ funding: 'server-endpoint' }), true);
  assert.equal(usesSharedInference({ funding: 'user-key', key: 'fixture' }), false);
  assert.equal(usesSharedInference({ funding: 'chatgpt-plan' }), false);
});
