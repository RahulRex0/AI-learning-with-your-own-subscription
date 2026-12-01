import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import express, { type ErrorRequestHandler } from 'express';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import pg from 'pg';

const databaseUrl = process.env.TEST_DATABASE_URL;

function frame(event: object, newline = '\n') {
  return 'data: ' + JSON.stringify(event) + newline + newline;
}

function streamResponse(chunks: string[], headers?: HeadersInit) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { headers });
}

function eventStream(...chunks: string[]) {
  return streamResponse(chunks, { 'Content-Type': 'text/event-stream' });
}

test('ChatGPT plan requires workspace approval and streams without API-key fallback', { skip: !databaseUrl }, async (t) => {
  const schema = 'siwc_test_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Pool({ connectionString: databaseUrl });
  await admin.query('CREATE SCHEMA ' + schema);
  const database = new URL(databaseUrl!);
  database.searchParams.set('options', '-c search_path=' + schema);
  const env = { ...process.env };
  t.after(async () => {
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
    process.env = env;
  });
  const origin = 'http://127.0.0.1:5173';
  Object.assign(process.env, {
    DATABASE_URL: database.href,
    APP_ORIGIN: origin,
    HOST: '127.0.0.1',
    WEB_HOST: '127.0.0.1',
    WEB_PORT: '5173',
    TRUST_PROXY_HOPS: '0',
    SIWC_ENABLED: 'true',
    SIWC_TOKEN_KEY: randomBytes(32).toString('hex'),
    OPENAI_API_KEY: 'this-key-must-not-be-used',
  });
  const [{ migrate, pool }, { openSiwcProfile, sealSiwcProfile, siwcRoutes }, { getAccountProviderCatalog, resolveProvider, generate }, { conversationRoutes }, { workspaceRoutes }] = await Promise.all([
    import('../server/db.js'), import('../server/siwc.js'), import('../server/providers.js'), import('../server/conversation.js'), import('../server/workspace.js'),
  ]);
  t.after(() => pool.end());
  await migrate();
  const { rows: [owner] } = await pool.query<{ id: string }>('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [outsider] } = await pool.query<{ id: string }>('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [session] } = await pool.query<{ id: string }>(
    "INSERT INTO study_sessions(user_id,title,mode) VALUES($1,'Plan approval','personal') RETURNING id", [owner.id]);
  const messagePath = '/sessions/' + session.id + '/messages';
  const app = express();
  app.use(express.json(), (req, res, next) => {
    const id = req.get('x-test-account');
    if (id !== owner.id && id !== outsider.id) { res.status(401).end(); return; }
    res.locals.account = { id, settings: {} };
    next();
  }, workspaceRoutes, siwcRoutes, conversationRoutes);
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error.status ?? 500).json({ error: error.message });
  };
  app.use(errors);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port;
  const requester = globalThis.fetch;
  let authorization: URL;
  let activeToken = 'mock-access';
  let lastRevoke = '';
  let revokeStatus = 200;
  const revokedClients: string[] = [];
  let refreshCount = 0;
  let inferenceCount = 0;
  const inferenceResponses: Response[] = [];
  const inferenceSignals: (AbortSignal | null | undefined)[] = [];
  const inferenceReasoning: unknown[] = [];
  const planEfforts = ['low', 'medium', 'xhigh'] as const;
  const issuer = 'https://auth.openai.com';
  const api = 'https://api.openai.com/v1';
  const clientId = 'oaiapp_fixture';
  const secondClientId = 'oaiapp_other_fixture';
  const accessOnlyClientId = 'oaiapp_access_fixture';
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const signingKey = { ...await exportJWK(publicKey), kid: 'siwc-fixture', alg: 'RS256', use: 'sig' };
  const grantedScopes = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';

  globalThis.fetch = async (resource, init) => {
    const url = new URL(resource instanceof Request ? resource.url : String(resource));
    if (url.origin === issuer) {
      if (url.pathname === '/.well-known/jwks.json') return Response.json({ keys: [signingKey] });
      if (url.pathname === '/.well-known/openid-configuration') {
        return Response.json({ revocation_endpoint: issuer + '/oauth/revoke' });
      }
      const form = new URLSearchParams(String(init?.body));
      if (url.pathname === '/oauth/revoke') {
        assert.ok([clientId, secondClientId, accessOnlyClientId].includes(form.get('client_id') ?? ''));
        revokedClients.push(form.get('client_id')!);
        lastRevoke = form.get('token') ?? '';
        assert.ok(['refresh_token', 'access_token'].includes(form.get('token_type_hint') ?? ''));
        return new Response('', { status: revokeStatus });
      }
      assert.equal(form.get('client_id'), clientId);
      assert.equal(url.pathname, '/api/accounts/oauth/token');
      assert.equal(form.get('resource'), api);
      if (form.get('grant_type') === 'refresh_token') {
        assert.equal(form.get('refresh_token'), 'mock-renewable');
        assert.equal(form.get('scope'), null);
        activeToken = 'mock-rotated-access';
        refreshCount += 1;
        return Response.json({ access_token: activeToken, refresh_token: 'mock-rotated-refresh', token_type: 'Bearer', expires_in: 3600, scope: grantedScopes });
      }
      assert.equal(form.get('grant_type'), 'authorization_code');
      assert.equal(form.get('code'), 'mock-code');
      assert.equal(form.get('redirect_uri'), authorization.searchParams.get('redirect_uri'));
      assert.equal(createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url'), authorization.searchParams.get('code_challenge'));
      const idToken = await new SignJWT({ email: 'fixture@example.test', name: 'Fixture Student', nonce: authorization.searchParams.get('nonce') })
        .setProtectedHeader({ alg: 'RS256', kid: 'siwc-fixture' }).setIssuer(issuer).setAudience(clientId).setSubject('mock-confirmed-identity')
        .setIssuedAt().setExpirationTime('1 hour').sign(privateKey);
      return Response.json({ access_token: activeToken, refresh_token: 'mock-renewable', id_token: idToken, token_type: 'Bearer', expires_in: 3600, scope: grantedScopes });
    }
    if (url.origin === 'https://api.openai.com') {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('Authorization'), 'Bearer ' + activeToken);
      if (url.pathname === '/v1/models') {
        return Response.json({ models: [
          {
            slug: 'plan-model', display_name: 'Eligible model', visibility: 'list',
            default_reasoning_level: 'low',
            supported_reasoning_levels: planEfforts.map(effort => ({ effort, description: 'Fixture model effort' })),
          },
          { slug: 'gpt-6.2-sol', display_name: 'Legacy model', visibility: 'list' },
          { slug: 'hidden-model', display_name: 'Hidden model', visibility: 'hidden' },
        ] });
      }
      assert.equal(url.pathname, '/v1/responses');
      assert.equal(headers.get('Accept'), 'text/event-stream');
      inferenceCount += 1;
      inferenceSignals.push(init?.signal);
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, 'plan-model');
      assert.equal(body.store, false);
      assert.equal(body.stream, true);
      assert.equal('max_output_tokens' in body, false);
      inferenceReasoning.push(body.reasoning);
      const direct = body.instructions === 'Act as a tutor.';
      if (direct) assert.deepEqual(body.input, [{ role: 'user', content: 'Practice' }]);
      const prepared = inferenceResponses.shift();
      if (prepared) return prepared;
      const delta = direct ? 'Learning' : JSON.stringify({ text: 'Learning', activity: 'learning', components: [] });
      return eventStream(frame({ type: 'response.output_text.delta', delta }), frame({ type: 'response.completed' }));
    }
    assert.equal(url.hostname, '127.0.0.1', 'Fixture must never use live external authentication');
    return requester(resource, init);
  };
  t.after(() => { globalThis.fetch = requester; });

  const request = (path: string, options: { method?: string; user?: string; origin?: string; body?: object } = {}) => requester(base + path, {
    method: options.method ?? 'GET', headers: { 'X-Test-Account': options.user ?? owner.id, Origin: options.origin ?? origin, 'Content-Type': 'application/json' },
    body: options.body ? JSON.stringify(options.body) : undefined, signal: AbortSignal.timeout(15_000),
  });
  assert.equal((await request('/siwc/start', { method: 'POST', origin: 'https://example.test' })).status, 403);
  const start = await request('/siwc/start', { method: 'POST', body: {} });
  assert.equal(start.status, 200);
  authorization = new URL((await start.json()).authorizationUrl);
  assert.equal(authorization.origin, issuer);
  assert.equal(authorization.searchParams.get('client_id'), 'dynamic_agent_client');
  const hostId = authorization.searchParams.get('ext_agent_host_id');
  assert.match(hostId ?? '', /^urn:uuid:/);
  const callback = new URL(authorization.searchParams.get('redirect_uri')!);
  assert.equal(callback.hostname, '127.0.0.1');
  assert.equal(callback.pathname, '/auth/callback');
  // A malformed or unrelated callback does not consume the pending sign-in.
  callback.searchParams.set('state', 'x'.repeat(43));
  assert.equal((await requester(callback)).status, 400);
  callback.searchParams.set('state', authorization.searchParams.get('state')!);
  callback.searchParams.set('code', 'mock-code');
  callback.searchParams.set('client_id', clientId);
  assert.equal((await requester(callback)).status, 200);

  const status = await (await request('/siwc')).json();
  assert.equal(status.pending, false);
  assert.deepEqual(status.connection.models, [
    { id: 'plan-model', name: 'Eligible model', reasoningEfforts: planEfforts, defaultReasoningEffort: 'low' },
    { id: 'gpt-6.2-sol', name: 'Legacy model' },
  ]);
  assert.equal(status.connection.planEnabled, true);
  assert.equal(status.connection.contextApproved, false);
  const connectionId: string = status.connection.id;
  assert.doesNotMatch(JSON.stringify(status), /mock-access|mock-renewable|mock-confirmed-identity/);
  assert.deepEqual((await (await request('/siwc', { user: outsider.id })).json()).connections, []);
  assert.equal((await request('/siwc/select', { method: 'POST', user: outsider.id, body: { connectionId } })).status, 404);
  const getChatgpt = async () => (await getAccountProviderCatalog(owner.id)).find(provider => provider.id === 'chatgpt');
  assert.equal((await getChatgpt())?.funding, 'chatgpt-plan');
  assert.deepEqual((await getChatgpt())?.chatgptApproval, { connectionId, granted: false });

  const selection = { id: 'chatgpt' as const, model: 'plan-model' };
  const model = resolveProvider(selection, owner.id, connectionId);
  const turn = [{ role: 'user' as const, content: 'Practice' }];
  const message = { provider: selection, content: 'Practice', chatgptConnectionId: connectionId };
  assert.equal((await request(messagePath, { method: 'POST', body: { ...message, consent: true } })).status, 403);
  await assert.rejects(generate(model, 'Act as a tutor.', turn), { status: 403 });
  assert.equal(inferenceCount, 0);

  const approve = { method: 'POST', body: { connectionId, approved: true } };
  assert.equal((await request('/siwc/approval', { ...approve, origin: 'http://localhost:5173' })).status, 403);
  assert.equal((await request('/siwc/approval', { ...approve, user: outsider.id })).status, 404);
  assert.equal((await request('/siwc/approval', { ...approve, body: { connectionId: randomUUID(), approved: true } })).status, 404);
  assert.equal((await request('/siwc/approval', approve)).status, 204);
  assert.deepEqual((await getChatgpt())?.chatgptApproval, { connectionId, granted: true });

  const refreshSignIn = await request('/siwc/start', { method: 'POST', body: { connectionId } });
  assert.equal(refreshSignIn.status, 200);
  authorization = new URL((await refreshSignIn.json()).authorizationUrl);
  const returningCallback = new URL(authorization.searchParams.get('redirect_uri')!);
  returningCallback.searchParams.set('state', authorization.searchParams.get('state')!);
  returningCallback.searchParams.set('code', 'mock-code');
  assert.equal((await requester(returningCallback)).status, 200);
  assert.equal((await (await request('/siwc')).json()).connection.contextApproved, true);

  const { rows: [record] } = await pool.query('SELECT user_id, client_id, sealed_profile FROM siwc_connections WHERE id=$1', [connectionId]);
  assert.ok(!record.sealed_profile.includes('mock-access'));
  assert.throws(() => openSiwcProfile({ ...record, user_id: outsider.id }), /could not unlock/);
  const { credentials, ...identity } = openSiwcProfile(record);
  assert.ok(credentials);
  const otherProfile = sealSiwcProfile({ ...identity, credentials, subject: 'other-confirmed-identity', contextApprovedAt: undefined }, owner.id, secondClientId);
  const { rows: [other] } = await pool.query<{ id: string }>(
    'INSERT INTO siwc_connections(user_id,client_id,sealed_profile) VALUES($1,$2,$3) RETURNING id', [owner.id, secondClientId, otherProfile]);
  const accessOnlyProfile = sealSiwcProfile({
    ...identity, credentials: { ...credentials, accessToken: 'mock-access-only', refreshToken: undefined }, contextApprovedAt: undefined,
  }, owner.id, accessOnlyClientId);
  await pool.query('INSERT INTO siwc_connections(user_id,client_id,sealed_profile) VALUES($1,$2,$3)', [owner.id, accessOnlyClientId, accessOnlyProfile]);
  const select = (id: string) => request('/siwc/select', { method: 'POST', body: { connectionId: id } });
  assert.equal((await (await select(other.id)).json()).connection.contextApproved, false);
  assert.equal((await request('/siwc/approval', approve)).status, 404);
  assert.equal((await request(messagePath, { method: 'POST', body: message })).status, 409);
  await assert.rejects(generate(model, 'Act as a tutor.', turn), { status: 409 });
  assert.equal(inferenceCount, 0);
  assert.equal((await (await select(connectionId)).json()).connection.contextApproved, true);
  const revoke = { method: 'POST', body: { connectionId, approved: false } };
  assert.equal((await request('/siwc/approval', revoke)).status, 204);
  assert.deepEqual((await getChatgpt())?.chatgptApproval, { connectionId, granted: false });
  await assert.rejects(generate(model, 'Act as a tutor.', turn), { status: 403 });
  assert.equal((await request('/siwc/approval', approve)).status, 204);

  const approvedMessage = await request(messagePath, { method: 'POST', body: message });
  assert.equal(approvedMessage.status, 200);
  assert.match(await approvedMessage.text(), /"type":"done"/);
  const expired = sealSiwcProfile({ ...identity, credentials: { ...credentials, expiresAt: Date.now() - 1 } }, owner.id, clientId);
  await pool.query('UPDATE siwc_connections SET sealed_profile=$2 WHERE id=$1', [connectionId, expired]);
  assert.equal((await generate(model, 'Act as a tutor.', turn)).text, 'Learning');
  assert.equal(refreshCount, 1);
  assert.equal(inferenceCount, 2);

  await t.test('exposes model efforts and sends only a supported explicit selection', async () => {
    const catalog = await getChatgpt();
    const capabilities = catalog?.modelCapabilities['plan-model'];
    assert.equal(capabilities?.reasoningEffort, true);
    assert.deepEqual(capabilities?.reasoningEfforts, planEfforts);
    assert.equal(capabilities?.defaultReasoningEffort, 'low');
    assert.deepEqual(catalog?.capabilities.reasoningEfforts, planEfforts);
    assert.deepEqual(catalog?.modelCapabilities['gpt-6.2-sol']?.reasoningEfforts, ['low', 'medium', 'high']);

    assert.deepEqual(inferenceReasoning, [undefined, undefined]);
    const before = inferenceCount;
    const selected = await request(messagePath, { method: 'POST', body: {
      ...message, provider: { ...selection, reasoningEffort: 'xhigh' },
    } });
    assert.equal(selected.status, 200);
    assert.match(await selected.text(), /"type":"done"/);
    assert.equal(inferenceCount - before, 1);
    assert.deepEqual(inferenceReasoning.at(-1), { effort: 'xhigh' });

    assert.equal((await generate(model, 'Act as a tutor.', turn)).text, 'Learning');
    assert.equal(inferenceReasoning.at(-1), undefined);
    const unsupported = resolveProvider({ ...selection, reasoningEffort: 'high' }, owner.id, connectionId);
    await assert.rejects(generate(unsupported, 'Act as a tutor.', turn), {
      status: 422, message: /reasoning effort/i,
    });
    assert.equal(inferenceCount - before, 2);
  });

  await t.test('retries a closed Plan stream and saves just one roadmap and message pair', async () => {
    const { rows: [plan] } = await pool.query<{ id: string }>(
      "INSERT INTO study_sessions(user_id,title,mode) VALUES($1,'Software engineering','plan') RETURNING id", [owner.id]);
    const content = 'Show me a roadmap to become a software engineer.';
    const roadmap = {
      type: 'roadmap',
      title: 'Software engineering roadmap',
      steps: [
        { title: 'Learn programming fundamentals', description: 'Write small programs that use functions and loops.', minutes: 45 },
        { title: 'Practice debugging', description: 'Fix a failing test and explain the cause.', minutes: 30 },
        { title: 'Build a small application', description: 'Create a command line tool that reads a file.', minutes: 60 },
        { title: 'Share a portfolio project', description: 'Document and demonstrate your working project.', minutes: 30 },
      ],
    };
    const reply = 'Start with programming fundamentals, then build and share a small project.';
    const before = inferenceCount;
    inferenceResponses.push(
      eventStream(frame({ type: 'response.created' })),
      streamResponse([
        frame({ type: 'response.output_text.delta', delta: JSON.stringify({ text: reply, activity: 'planning', components: [roadmap] }) }),
        frame({ type: 'response.completed' }),
      ]),
    );
    const response = await request('/sessions/' + plan.id + '/messages', { method: 'POST', body: { ...message, content } });
    assert.equal(response.status, 200);
    const events = (await response.text()).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.deepEqual(events.map(event => event.type), ['delta', 'done']);
    const done = events.at(-1);
    assert.equal(done.assistantMessage.content, reply);
    assert.equal(done.artifacts.length, 1);
    assert.equal(done.artifacts[0].component.title, roadmap.title);
    assert.equal(done.artifacts[0].component.type, 'roadmap');
    const { rows } = await pool.query('SELECT role,content FROM messages WHERE session_id=$1 ORDER BY (role = \'assistant\')', [plan.id]);
    assert.deepEqual(rows, [{ role: 'user', content }, { role: 'assistant', content: reply }]);
    const { rows: artifacts } = await pool.query("SELECT component->>'type' AS type FROM artifacts WHERE session_id=$1", [plan.id]);
    assert.deepEqual(artifacts, [{ type: 'roadmap' }]);
    assert.equal(inferenceCount - before, 2);
    assert.ok(inferenceSignals.at(-2));
    assert.equal(inferenceSignals.at(-1), inferenceSignals.at(-2));
  });

  await t.test('reads bare CR, split CRLF, and final Responses output without deltas', async () => {
    const before = inferenceCount;
    const mixedFrame = frame({ type: 'response.output_text.delta', delta: 'ing' }, '\r\n');
    inferenceResponses.push(eventStream(
      frame({ type: 'response.output_text.delta', delta: 'Learn' }, '\r'),
      mixedFrame.slice(0, -1),
      mixedFrame.slice(-1),
      frame({ type: 'response.completed' }, '\r'),
    ));
    const chunks: string[] = [];
    assert.equal((await generate(model, 'Act as a tutor.', turn, chunk => chunks.push(chunk))).text, 'Learning');
    assert.deepEqual(chunks, ['Learn', 'ing']);
    chunks.length = 0;

    inferenceResponses.push(eventStream(frame({ type: 'response.completed', response: { status: 'completed', output: [
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Internal analysis' }] },
      { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Learning' }] },
    ] } })));
    assert.equal((await generate(model, 'Act as a tutor.', turn, chunk => chunks.push(chunk))).text, 'Learning');
    assert.deepEqual(chunks, ['Learning']);
    assert.equal(inferenceCount - before, 2);
  });

  await t.test('reads headerless ChatGPT streams and still requires a completed response', async () => {
    const before = inferenceCount;
    const delta = frame({ type: 'response.output_text.delta', delta: 'Learning' });
    const complete = streamResponse([delta, frame({ type: 'response.completed' })]);
    const incomplete = streamResponse([delta, 'data: [DONE]\n\n']);
    assert.equal(complete.headers.has('Content-Type'), false);
    assert.equal(incomplete.headers.has('Content-Type'), false);
    inferenceResponses.push(complete, incomplete);

    const chunks: string[] = [];
    assert.equal((await generate(model, 'Act as a tutor.', turn, chunk => chunks.push(chunk))).text, 'Learning');
    assert.deepEqual(chunks, ['Learning']);
    await assert.rejects(generate(model, 'Act as a tutor.', turn), /connection closed before the reply finished/i);
    assert.equal(inferenceCount - before, 2);
  });

  await t.test('requires response.completed and limits retries to an interruption before delivery', async () => {
    let before = inferenceCount;
    inferenceResponses.push(eventStream(frame({ type: 'response.created' })), eventStream('data: [DONE]\n\n'));
    await assert.rejects(generate(model, 'Act as a tutor.', turn), /connection closed before the reply finished/i);
    assert.equal(inferenceCount - before, 2);

    before = inferenceCount;
    inferenceResponses.push(new Response(new ReadableStream({
      pull(controller) { controller.error(new TypeError('Fixture disconnected')); },
    }), { headers: { 'Content-Type': 'text/event-stream' } }));
    const retried = await generate(model, 'Act as a tutor.', turn);
    assert.equal(retried.text, 'Learning');
    assert.equal(retried.retryCount, 1);
    assert.equal(inferenceCount - before, 2);

    before = inferenceCount;
    const partial = () => eventStream(
      frame({ type: 'response.output_text.delta', delta: 'Learning' }),
      frame({ type: 'response.output_text.done', text: 'Learning' }),
    );
    inferenceResponses.push(partial(), partial());
    const chunks: string[] = [];
    await assert.rejects(generate(model, 'Act as a tutor.', turn, chunk => chunks.push(chunk)), /connection closed before the reply finished/i);
    assert.deepEqual(chunks, ['Learning']);
    assert.equal(inferenceCount - before, 1);
    await assert.rejects(generate(model, 'Act as a tutor.', turn), /connection closed before the reply finished/i);
    assert.equal(inferenceCount - before, 2);
  });

  await t.test('distinguishes Responses refusals and filtering from an invalid tutor reply', async () => {
    const before = inferenceCount;
    inferenceResponses.push(
      eventStream(frame({ type: 'response.refusal.delta', delta: 'private refusal' })),
      eventStream(frame({ type: 'response.completed', response: { status: 'completed', output: [
        { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'private refusal' }] },
      ] } })),
      eventStream(frame({ type: 'response.incomplete', response: { incomplete_details: { reason: 'content_filter' } } })),
    );
    await assert.rejects(generate(model, 'Act as a tutor.', turn), { category: 'provider_refused' });
    await assert.rejects(generate(model, 'Act as a tutor.', turn), { category: 'provider_refused' });
    await assert.rejects(generate(model, 'Act as a tutor.', turn), { category: 'provider_filtered' });
    assert.equal(inferenceCount - before, 3);
  });

  await t.test('preserves explicit ChatGPT limits and rejects malformed replies without retrying', async () => {
    let before = inferenceCount;
    inferenceResponses.push(eventStream(frame({ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded' } } })));
    await assert.rejects(generate(model, 'Act as a tutor.', turn), /usage limit reached/);
    assert.equal(inferenceCount - before, 1);

    before = inferenceCount;
    inferenceResponses.push(eventStream(frame({ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } })));
    await assert.rejects(generate(model, 'Act as a tutor.', turn), /output limit/i);
    assert.equal(inferenceCount - before, 1);

    before = inferenceCount;
    inferenceResponses.push(
      eventStream('data: invalid JSON\n\n'),
      Response.json({ status: 'completed' }),
      new Response('<html>Unexpected response</html>', { headers: { 'Content-Type': 'text/html' } }),
    );
    await assert.rejects(generate(model, 'Act as a tutor.', turn), /invalid response/i);
    await assert.rejects(generate(model, 'Act as a tutor.', turn), /unexpected response format/i);
    await assert.rejects(generate(model, 'Act as a tutor.', turn), /unexpected response format/i);
    assert.equal(inferenceCount - before, 3);
  });

  const beforeDisconnect = inferenceCount;
  assert.deepEqual(await (await request('/siwc', { method: 'DELETE' })).json(), { revoked: true });
  assert.equal(lastRevoke, 'mock-rotated-refresh');
  const disconnected = (await (await request('/siwc')).json()).connection;
  assert.equal(disconnected.needsSignIn, true);
  assert.equal(disconnected.contextApproved, false);
  assert.equal((await request('/siwc/approval', approve)).status, 422);
  await assert.rejects(generate(model, 'Act as a tutor.', turn), /Reconnect/);
  assert.equal(inferenceCount, beforeDisconnect);

  const again = await request('/siwc/start', { method: 'POST', body: { connectionId: status.connection.id } });
  const reauth = new URL((await again.json()).authorizationUrl);
  authorization = reauth;
  assert.equal(reauth.searchParams.get('client_id'), clientId);
  assert.equal(reauth.searchParams.get('ext_agent_host_id'), hostId);
  assert.equal(reauth.searchParams.get('agent_name_hint'), null);
  const reauthCallback = new URL(reauth.searchParams.get('redirect_uri')!);
  reauthCallback.searchParams.set('state', reauth.searchParams.get('state')!);
  reauthCallback.searchParams.set('code', 'mock-code');
  assert.equal((await requester(reauthCallback)).status, 200);

  revokeStatus = 503;
  assert.deepEqual(await (await request('/siwc', { method: 'DELETE' })).json(), { revoked: false });
  const pendingDisconnect = (await (await request('/siwc')).json()).connection;
  assert.equal(pendingDisconnect.revocationPending, true);
  assert.equal(pendingDisconnect.planEnabled, false);
  assert.deepEqual(pendingDisconnect.models, []);
  const { rows: [pendingRecord] } = await pool.query('SELECT user_id,client_id,sealed_profile FROM siwc_connections WHERE id=$1', [connectionId]);
  assert.equal(openSiwcProfile(pendingRecord).credentials?.refreshToken, 'mock-renewable');
  await assert.rejects(generate(model, 'Act as a tutor.', turn), /awaiting provider revocation/);
  assert.equal((await request('/siwc/start', { method: 'POST', body: { connectionId } })).status, 409);
  assert.equal((await request('/siwc/start', { method: 'POST', body: { newConnection: true } })).status, 409);
  const beforeAccountRevocation = revokedClients.length;
  assert.equal((await request('/account', { method: 'DELETE' })).status, 503);
  assert.deepEqual([...new Set(revokedClients.slice(beforeAccountRevocation))].sort(), [clientId, secondClientId, accessOnlyClientId].sort());
  assert.equal((await pool.query('SELECT 1 FROM users WHERE id=$1', [owner.id])).rowCount, 1);

  revokeStatus = 200;
  assert.deepEqual(await (await request('/siwc', { method: 'DELETE' })).json(), { revoked: true });
  assert.equal(openSiwcProfile((await pool.query('SELECT user_id,client_id,sealed_profile FROM siwc_connections WHERE id=$1', [connectionId])).rows[0]).credentials, undefined);
  assert.equal((await request('/account', { method: 'DELETE' })).status, 204);
  assert.equal((await pool.query('SELECT 1 FROM users WHERE id=$1', [owner.id])).rowCount, 0);

  process.env.WEB_HOST = '0.0.0.0';
  assert.equal((await (await request('/siwc')).json()).available, false);
  assert.throws(() => resolveProvider(selection, owner.id), /local Study AI/);
});
