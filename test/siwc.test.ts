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
  const [
    { migrate, pool },
    { openSiwcProfile, sealSiwcProfile, siwcAuthRoutes, siwcRoutes },
    { getAccountProviderCatalog, resolveProvider, generate },
    { conversationRoutes },
    { workspaceEntry, workspaceRoutes },
    { login, logout, register, requireAccount },
  ] = await Promise.all([
    import('../server/db.js'),
    import('../server/siwc.js'),
    import('../server/providers.js'),
    import('../server/conversation.js'),
    import('../server/workspace.js'),
    import('../server/auth.js'),
  ]);
  t.after(() => pool.end());
  await migrate();
  const { rows: [owner] } = await pool.query<{ id: string }>('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [outsider] } = await pool.query<{ id: string }>('INSERT INTO users DEFAULT VALUES RETURNING id');
  const { rows: [session] } = await pool.query<{ id: string }>(
    "INSERT INTO study_sessions(user_id,title,mode) VALUES($1,'Plan approval','personal') RETURNING id", [owner.id]);
  const messagePath = '/sessions/' + session.id + '/messages';
  const app = express();
  app.use(express.json());
  app.post('/api/auth/register', register);
  app.post('/api/auth/login', login);
  app.post('/api/auth/logout', logout);
  app.use('/api', siwcAuthRoutes, workspaceEntry, requireAccount, workspaceRoutes, siwcRoutes, conversationRoutes);
  app.use((req, res, next) => {
    const id = req.get('x-test-account');
    if (id !== owner.id && id !== outsider.id) { res.status(401).end(); return; }
    res.locals.account = { id, settings: {} };
    next();
  }, workspaceRoutes, siwcRoutes, conversationRoutes);
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    res.status(error.status ?? 500).json({ error: error.message, code: error.code });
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
  let codeExchanges = 0;
  let rejectCode = false;
  let inferenceCount = 0;
  const inferenceResponses: Response[] = [];
  const inferenceSignals: (AbortSignal | null | undefined)[] = [];
  const inferenceReasoning: unknown[] = [];
  const planEfforts = ['low', 'medium', 'xhigh'] as const;
  const issuer = 'https://auth.openai.com';
  const api = 'https://api.openai.com/v1';
  const clientId = 'oaiapp_fixture';
  let codeClientId = clientId;
  let codeSubject = 'mock-confirmed-identity';
  let codeEmail = 'fixture@example.test';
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
      assert.equal(form.get('client_id'), form.get('grant_type') === 'refresh_token' ? clientId : codeClientId);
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
      codeExchanges += 1;
      assert.equal(form.get('code'), 'mock-code');
      assert.equal(form.get('redirect_uri'), authorization.searchParams.get('redirect_uri'));
      assert.equal(createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url'), authorization.searchParams.get('code_challenge'));
      if (rejectCode) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      const idToken = await new SignJWT({ email: codeEmail, name: 'Fixture Student', nonce: authorization.searchParams.get('nonce') })
        .setProtectedHeader({ alg: 'RS256', kid: 'siwc-fixture' }).setIssuer(issuer).setAudience(codeClientId).setSubject(codeSubject)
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
  process.env.WEB_HOST = '0.0.0.0';
  try {
    const catalog = await getAccountProviderCatalog(owner.id);
    assert.equal(catalog.find(provider => provider.id === 'chatgpt')?.enabled, false);
    assert.deepEqual(await (await request('/siwc')).json(), { available: false, connections: [] });
    assert.equal((await request('/siwc/start', { method: 'POST' })).status, 503);
  } finally {
    process.env.WEB_HOST = '127.0.0.1';
  }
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

  await t.test('reuses the issued registration when adding another ChatGPT account is retried', async () => {
    const addAccount = { method: 'POST', body: { newConnection: true } };
    codeClientId = secondClientId;
    rejectCode = true;
    try {
      const first = await request('/siwc/start', addAccount);
      assert.equal(first.status, 200);
      authorization = new URL((await first.json()).authorizationUrl);
      assert.equal(authorization.searchParams.get('client_id'), 'dynamic_agent_client');
      const failed = new URL(authorization.searchParams.get('redirect_uri')!);
      failed.searchParams.set('state', authorization.searchParams.get('state')!);
      failed.searchParams.set('code', 'mock-code');
      failed.searchParams.set('client_id', codeClientId);
      assert.equal((await requester(failed)).status, 400);
      assert.equal((await (await request('/siwc')).json()).connection.id, connectionId);

      const retry = await request('/siwc/start', addAccount);
      assert.equal(retry.status, 200);
      try {
        const retryUrl = new URL((await retry.json()).authorizationUrl);
        assert.equal(retryUrl.searchParams.get('client_id'), secondClientId);
        assert.notEqual(retryUrl.searchParams.get('state'), authorization.searchParams.get('state'));
      } finally {
        await request('/siwc/cancel', { method: 'POST' });
      }
    } finally {
      rejectCode = false;
      codeClientId = clientId;
    }
  });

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

    assert.deepEqual(inferenceReasoning, [{ summary: 'auto' }, undefined]);
    const before = inferenceCount;
    const reasoning = { item_id: 'reasoning_fixture', output_index: 0, summary_index: 0 };
    const prefix = 'Compare the examples.';
    const rest = ' Identify the common pattern.';
    inferenceResponses.push(eventStream(
      frame({ type: 'response.reasoning_text.delta', ...reasoning, delta: 'fixture private reasoning' }),
      frame({ type: 'response.reasoning_summary_text.delta', ...reasoning, delta: prefix }),
      frame({ type: 'response.reasoning_summary_text.delta', ...reasoning, delta: rest }),
      frame({ type: 'response.reasoning_summary_text.done', ...reasoning, text: prefix + rest }),
      frame({ type: 'response.output_text.delta', delta: JSON.stringify({ text: 'Learning', activity: 'learning', components: [] }) }),
      frame({ type: 'response.completed' }),
    ));
    const selected = await request(messagePath, { method: 'POST', body: {
      ...message, provider: { ...selection, reasoningEffort: 'xhigh' },
    } });
    assert.equal(selected.status, 200);
    const body = await selected.text();
    assert.doesNotMatch(body, /fixture private reasoning/u);
    const events = body.trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(events.filter(event => event.type === 'reasoning_summary'), [
      { type: 'reasoning_summary', text: prefix },
      { type: 'reasoning_summary', text: prefix + rest },
    ]);
    assert.equal(events.at(-1)?.type, 'done');
    assert.equal(events.at(-1)?.assistantMessage.content, 'Learning');
    assert.equal(inferenceCount - before, 1);
    assert.deepEqual(inferenceReasoning.at(-1), { effort: 'xhigh', summary: 'auto' });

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

    const summaries: string[] = [];
    inferenceResponses.push(eventStream(frame({ type: 'response.completed', response: { status: 'completed', output: [
      {
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: 'Public fixture summary.' }],
        content: [{ type: 'reasoning_text', text: 'fixture private reasoning' }],
      },
      { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Learning' }] },
    ] } })));
    const complete = await generate(model, 'Act as a tutor.', turn, chunk => chunks.push(chunk), undefined, {
      onReasoningSummary: summary => summaries.push(summary),
    });
    assert.equal(complete.text, 'Learning');
    assert.deepEqual(chunks, ['Learning']);
    assert.deepEqual(summaries, ['Public fixture summary.']);
    assert.deepEqual(inferenceReasoning.at(-1), { summary: 'auto' });
    assert.equal(inferenceCount - before, 2);
  });

  await t.test('retries an unsupported public summary request with its explicit reasoning effort intact', async () => {
    const before = inferenceCount;
    const summaries: string[] = [];
    const requested = resolveProvider({ ...selection, reasoningEffort: 'xhigh' }, owner.id, connectionId);
    const options = { onReasoningSummary: (text: string) => summaries.push(text) };
    inferenceResponses.push(
      Response.json({ error: { code: 'unsupported_parameter', param: 'reasoning.summary', message: 'Unsupported summary.' } }, { status: 400 }),
      eventStream(
        frame({ type: 'response.reasoning_text.delta', delta: 'fixture private reasoning' }),
        frame({ type: 'response.output_text.delta', delta: 'Learning' }),
        frame({ type: 'response.completed' }),
      ),
      Response.json({ error: { code: 'unsupported_parameter', param: 'input', message: 'Unsupported input.' } }, { status: 400 }),
    );
    assert.equal((await generate(requested, 'Act as a tutor.', turn, undefined, undefined, options)).text, 'Learning');
    assert.deepEqual(inferenceReasoning.slice(before), [{ effort: 'xhigh', summary: 'auto' }, { effort: 'xhigh' }]);
    assert.deepEqual(summaries, []);
    await assert.rejects(generate(requested, 'Act as a tutor.', turn, undefined, undefined, options), { status: 400 });
    assert.equal(inferenceCount - before, 3);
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

  const browser = (path: string, options: { cookie?: string; body?: object } = {}) => requester(base + '/api' + path, {
    method: options.body ? 'POST' : 'GET',
    headers: {
      Origin: origin, 'Content-Type': 'application/json',
      ...(options.cookie ? { Cookie: options.cookie } : {}),
    },
    body: options.body && JSON.stringify(options.body), signal: AbortSignal.timeout(15_000),
  });
  const responseCookie = (response: Response, name: string) =>
    response.headers.getSetCookie().find(value => value.startsWith(name + '='))?.split(';')[0];
  const usersCount = async () => (await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM users')).rows[0].count;

  type SignInAttempt = { cookie?: string; link?: boolean; approveStudyContext?: boolean };
  async function begin({ cookie, link, approveStudyContext }: SignInAttempt = {}) {
    const response = await browser('/auth/chatgpt/start', { cookie, body: { link, approveStudyContext } });
    assert.equal(response.status, 200, await response.clone().text());
    const bindingHeader = response.headers.getSetCookie().find(value => value.startsWith('study_chatgpt_attempt='));
    assert.ok(bindingHeader);
    assert.match(bindingHeader, /;\s*HttpOnly(?:;|$)/i);
    return { binding: bindingHeader.split(';')[0], url: new URL((await response.json()).authorizationUrl) };
  }

  async function authorize({ expectedClientId = 'dynamic_agent_client', ...attempt }: SignInAttempt & { expectedClientId?: string } = {}) {
    const { cookie, link } = attempt;
    const { binding, url } = await begin(attempt);
    const flowCookie = cookie ? binding + '; ' + cookie : binding;
    const status = await (await browser('/auth/chatgpt/status', { cookie: flowCookie })).json();
    assert.equal(status.pending, true);
    if (link) assert.equal(status.linking, true);
    authorization = url;
    assert.equal(authorization.origin, issuer);
    assert.equal(authorization.searchParams.get('client_id'), expectedClientId);
    const loginCallback = new URL(authorization.searchParams.get('redirect_uri')!);
    loginCallback.searchParams.set('state', authorization.searchParams.get('state')!);
    loginCallback.searchParams.set('code', 'mock-code');
    if (expectedClientId === 'dynamic_agent_client') loginCallback.searchParams.set('client_id', codeClientId);
    assert.equal((await requester(loginCallback)).status, 200);
    const ready = await (await browser('/auth/chatgpt/status', { cookie: flowCookie })).json();
    assert.equal(ready.ready, true);
    if (link) assert.equal(ready.linking, true);
    return binding;
  }

  async function complete(binding: string) {
    const response = await browser('/auth/chatgpt/finish', { cookie: binding, body: {} });
    assert.equal(response.status, 204, await response.clone().text());
    const sessionHeader = response.headers.getSetCookie().find(value => value.startsWith('study_session='));
    assert.ok(sessionHeader);
    assert.match(sessionHeader, /;\s*HttpOnly(?:;|$)/i);
    const savedRegistration = responseCookie(response, 'study_chatgpt_registration');
    assert.ok(savedRegistration);
    return { cookie: sessionHeader.split(';')[0], savedRegistration };
  }

  await t.test('signs into Study AI with the same ChatGPT grant that enables its default provider', async () => {
    codeSubject = 'workspace-login-subject';
    codeEmail = 'workspace-login@example.test';
    codeClientId = 'oaiapp_workspace_fixture';
    activeToken = 'mock-access';

    const passwordAccountResponse = await browser('/auth/register', { body: { email: codeEmail, password: 'test-fixture-password' } });
    assert.equal(passwordAccountResponse.status, 201);
    const passwordAccount = await passwordAccountResponse.json();
    const before = await usersCount();
    const beforeInference = inferenceCount;
    const beforeExchanges = codeExchanges;
    const availability = await browser('/auth/chatgpt');
    assert.equal(availability.status, 200);
    assert.deepEqual(await availability.json(), { available: true });

    const binding = await authorize();
    assert.equal(await usersCount(), before, 'the callback alone must leave the workspace signed out');
    assert.equal((await browser('/workspace', { cookie: binding })).status, 401);
    const unboundStatus = await browser('/auth/chatgpt/status');
    if (unboundStatus.ok) assert.equal((await unboundStatus.json()).ready, false);
    assert.equal((await browser('/auth/chatgpt/finish', { body: {} })).ok, false);
    const otherBrowser = await begin({ approveStudyContext: true });
    assert.notEqual(otherBrowser.binding, binding);
    assert.equal((await (await browser('/auth/chatgpt/status', { cookie: otherBrowser.binding })).json()).ready, false);
    assert.equal((await browser('/auth/chatgpt/cancel', { cookie: otherBrowser.binding, body: {} })).status, 204);

    const { cookie, savedRegistration } = await complete(binding);
    const workspaceResponse = await browser('/workspace', { cookie });
    assert.equal(workspaceResponse.status, 200);
    const workspace = await workspaceResponse.json();
    assert.equal(workspace.user.isGuest, false);
    assert.equal(workspace.user.chatgptLinked, true);
    assert.notEqual(workspace.user.id, passwordAccount.id);
    assert.equal(workspace.settings.provider.id, 'chatgpt');
    assert.equal(workspace.settings.provider.model, 'plan-model');
    const plan = workspace.providers.find((provider: { id: string }) => provider.id === 'chatgpt');
    assert.equal(plan.enabled, true);
    assert.equal(plan.chatgptApproval.granted, false);
    assert.equal(await usersCount(), before + 1);
    assert.equal((await browser('/auth/chatgpt/finish', { cookie: binding, body: {} })).ok, false);

    const sessionResponse = await browser('/sessions', { cookie, body: { title: 'ChatGPT login' } });
    assert.equal(sessionResponse.status, 201);
    const { id } = await sessionResponse.json();
    const messagePath = '/sessions/' + id + '/messages';
    const body = { content: 'Can you help me study?', consent: true };
    assert.equal((await browser(messagePath, { cookie, body })).status, 403);
    assert.equal(inferenceCount, beforeInference);
    const consent = await browser('/siwc/approval', {
      cookie, body: { connectionId: plan.chatgptApproval.connectionId, approved: true },
    });
    assert.equal(consent.status, 204);
    const reply = await browser(messagePath, { cookie, body });
    assert.equal(reply.status, 200);
    assert.match(await reply.text(), /"type":"done"/);
    assert.equal(inferenceCount, beforeInference + 1);
    assert.equal(codeExchanges, beforeExchanges + 1);

    const { cookie: returningCookie } = await complete(await authorize({
      cookie: savedRegistration, expectedClientId: codeClientId, approveStudyContext: false,
    }));
    const returning = await (await browser('/workspace', { cookie: returningCookie })).json();
    assert.equal(returning.user.id, workspace.user.id);
    assert.equal(returning.user.chatgptLinked, true);
    assert.equal(returning.settings.provider.id, 'chatgpt');
    const returningPlan = returning.providers.find((provider: { id: string }) => provider.id === 'chatgpt');
    assert.deepEqual(returningPlan.chatgptApproval, { ...plan.chatgptApproval, granted: true });
    assert.equal(codeExchanges, beforeExchanges + 2);
    assert.equal(await usersCount(), before + 1);

    const pause = await browser('/siwc/approval', {
      cookie: returningCookie, body: { connectionId: plan.chatgptApproval.connectionId, approved: false },
    });
    assert.equal(pause.status, 204);
    const { cookie: pausedCookie } = await complete(await authorize({ cookie: savedRegistration, expectedClientId: codeClientId }));
    const paused = await (await browser('/workspace', { cookie: pausedCookie })).json();
    const pausedPlan = paused.providers.find((provider: { id: string }) => provider.id === 'chatgpt');
    assert.deepEqual(pausedPlan.chatgptApproval, { ...plan.chatgptApproval, granted: false });
    assert.equal((await browser(messagePath, { cookie: pausedCookie, body })).status, 403);
    assert.equal(inferenceCount, beforeInference + 1);
  });

  await t.test('uses explicit sign-in consent for the first study request without another approval', async () => {
    codeSubject = 'sign-in-study-context-subject';
    codeEmail = 'sign-in-study-context@example.test';
    codeClientId = 'oaiapp_sign_in_study_context';
    activeToken = 'mock-access';

    const beforeInference = inferenceCount;
    const beforeExchanges = codeExchanges;
    const { cookie } = await complete(await authorize({ approveStudyContext: true }));
    const workspace = await (await browser('/workspace', { cookie })).json();
    assert.equal(workspace.settings.provider.id, 'chatgpt');
    assert.equal(workspace.settings.provider.model, 'plan-model');
    const plan = workspace.providers.find((provider: { id: string }) => provider.id === 'chatgpt');
    assert.equal(plan.enabled, true);
    assert.equal(plan.chatgptApproval.granted, true);

    const session = await browser('/sessions', { cookie, body: { title: 'Study with approved context' } });
    assert.equal(session.status, 201);
    const { id } = await session.json();
    const reply = await browser('/sessions/' + id + '/messages', {
      cookie, body: { content: 'Help me understand this concept.' },
    });
    assert.equal(reply.status, 200);
    assert.match(await reply.text(), /"type":"done"/);
    assert.equal(inferenceCount, beforeInference + 1);
    assert.equal(codeExchanges, beforeExchanges + 1);
  });

  await t.test('links ChatGPT to the explicitly authenticated password workspace and retains its history', async () => {
    codeSubject = 'explicitly-linked-subject';
    codeEmail = 'chatgpt-owner@example.test';
    codeClientId = 'oaiapp_linked_workspace';
    activeToken = 'mock-access';
    const credentials = { email: 'existing-workspace@example.test', password: 'test-fixture-password' };
    assert.notEqual(credentials.email, codeEmail);

    const registered = await browser('/auth/register', { body: credentials });
    assert.equal(registered.status, 201);
    const account = await registered.json();
    const originalSession = responseCookie(registered, 'study_session');
    assert.ok(originalSession);
    const history = await browser('/sessions', { cookie: originalSession, body: { title: 'Existing study history' } });
    assert.equal(history.status, 201);
    const { id: sessionId } = await history.json();
    const anotherLogin = await browser('/auth/login', { body: credentials });
    assert.equal(anotherLogin.status, 200);
    const otherSession = responseCookie(anotherLogin, 'study_session');
    assert.ok(otherSession);
    assert.notEqual(otherSession, originalSession);
    assert.equal((await browser('/auth/chatgpt/start', { body: { link: true } })).ok, false);

    const before = await usersCount();
    const endingBinding = await authorize({ cookie: otherSession, link: true });
    const ended = await browser('/auth/logout', { cookie: otherSession, body: {} });
    assert.equal(ended.status, 204);
    const endedFlow = endingBinding + '; ' + otherSession;
    assert.deepEqual(await (await browser('/auth/chatgpt/status', { cookie: endedFlow })).json(), { pending: false, ready: false });
    const endedFinish = await browser('/auth/chatgpt/finish', { cookie: endedFlow, body: {} });
    assert.equal(endedFinish.ok, false);

    const activeLogin = await browser('/auth/login', { body: credentials });
    assert.equal(activeLogin.status, 200);
    const activeSession = responseCookie(activeLogin, 'study_session');
    assert.ok(activeSession);
    const binding = await authorize({ cookie: originalSession, link: true });
    const originalFlow = binding + '; ' + originalSession;
    const otherFlow = binding + '; ' + activeSession;
    const beforeLink = await (await browser('/workspace', { cookie: originalSession })).json();
    assert.notEqual(beforeLink.user.chatgptLinked, true);
    assert.deepEqual(await (await browser('/auth/chatgpt/status', { cookie: otherFlow })).json(), { pending: false, ready: false });
    assert.equal((await browser('/auth/chatgpt/finish', { cookie: otherFlow, body: {} })).status, 409);
    assert.equal((await browser('/auth/chatgpt/finish', { cookie: binding, body: {} })).status, 409);

    const linked = await browser('/auth/chatgpt/finish', { cookie: originalFlow, body: {} });
    assert.equal(linked.status, 204, await linked.clone().text());
    const registration = responseCookie(linked, 'study_chatgpt_registration');
    assert.ok(registration);
    const linkedSession = responseCookie(linked, 'study_session') ?? originalSession;
    const workspace = await (await browser('/workspace', { cookie: linkedSession })).json();
    assert.equal(workspace.user.id, account.id);
    assert.equal(workspace.user.email, credentials.email);
    assert.equal(workspace.user.chatgptLinked, true);
    assert.equal(workspace.providers.find((provider: { id: string }) => provider.id === 'chatgpt')?.enabled, true);
    assert.ok(workspace.sessions.some((session: { id: string }) => session.id === sessionId));
    assert.equal(await usersCount(), before);

    const previousProvider = { id: 'openai', model: 'fixture-model', credentialSource: 'user' };
    const saved = await requester(base + '/api/settings', {
      method: 'PATCH', headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: linkedSession },
      body: JSON.stringify({ provider: previousProvider }),
    });
    assert.equal(saved.status, 200);
    assert.deepEqual((await saved.json()).provider, previousProvider);
    const signedOut = await browser('/auth/logout', { cookie: linkedSession, body: {} });
    assert.equal(signedOut.status, 204);
    const { cookie: signedIn } = await complete(await authorize({ cookie: registration, expectedClientId: codeClientId }));
    const returning = await (await browser('/workspace', { cookie: signedIn })).json();
    assert.equal(returning.user.id, account.id);
    assert.equal(returning.user.chatgptLinked, true);
    assert.deepEqual(returning.settings.provider, previousProvider);
    assert.ok(returning.sessions.some((session: { id: string }) => session.id === sessionId));
    assert.equal(await usersCount(), before);

    const anotherAccount = await browser('/auth/register', { body: { ...credentials, email: 'another-workspace@example.test' } });
    assert.equal(anotherAccount.status, 201);
    const anotherWorkspace = await anotherAccount.json();
    const anotherSession = responseCookie(anotherAccount, 'study_session');
    assert.ok(anotherSession);
    const beforeConflict = await usersCount();
    codeClientId = 'oaiapp_conflicting_workspace';
    const conflict = await authorize({ cookie: anotherSession, link: true });
    const conflictingFlow = conflict + '; ' + anotherSession;
    const rejected = await browser('/auth/chatgpt/finish', { cookie: conflictingFlow, body: {} });
    assert.equal(rejected.status, 409, await rejected.clone().text());
    assert.notEqual((await rejected.json()).code, 'chatgpt_empty_workspace');
    assert.equal((await browser('/auth/chatgpt/finish', { cookie: conflictingFlow, body: { transfer: true } })).status, 409);
    const unrelated = await (await browser('/workspace', { cookie: anotherSession })).json();
    assert.equal(unrelated.user.id, anotherWorkspace.id);
    assert.notEqual(unrelated.user.chatgptLinked, true);
    const retained = await (await browser('/workspace', { cookie: signedIn })).json();
    assert.equal(retained.user.id, account.id);
    assert.equal(retained.user.chatgptLinked, true);
    assert.ok(retained.sessions.some((session: { id: string }) => session.id === sessionId));
    assert.equal(await usersCount(), beforeConflict);
  });

  await t.test('requires explicit confirmation before transferring an empty ChatGPT-only workspace', async () => {
    codeSubject = 'transfer-empty-workspace-subject';
    codeEmail = 'transfer-chatgpt@example.test';
    codeClientId = 'oaiapp_empty_workspace';
    const { cookie: duplicateCookie } = await complete(await authorize());
    const duplicate = await (await browser('/workspace', { cookie: duplicateCookie })).json();
    assert.equal(duplicate.user.email, null);
    assert.equal(duplicate.user.chatgptLinked, true);

    const credentials = { email: 'transfer-target@example.test', password: 'test-fixture-password' };
    const registered = await browser('/auth/register', { body: credentials });
    assert.equal(registered.status, 201);
    const target = await registered.json();
    const targetSession = responseCookie(registered, 'study_session');
    assert.ok(targetSession);
    const history = await browser('/sessions', { cookie: targetSession, body: { title: 'Existing history before transfer' } });
    assert.equal(history.status, 201);
    const { id: historyId } = await history.json();
    assert.notEqual(duplicate.user.id, target.id);

    codeClientId = 'oaiapp_empty_workspace_transfer';
    const before = await usersCount();
    const binding = await authorize({ cookie: targetSession, link: true });
    const flow = binding + '; ' + targetSession;
    const needsConfirmation = await browser('/auth/chatgpt/finish', { cookie: flow, body: {} });
    assert.equal(needsConfirmation.status, 409);
    assert.equal((await needsConfirmation.json()).code, 'chatgpt_empty_workspace');
    assert.equal(await usersCount(), before);
    assert.equal((await browser('/workspace', { cookie: duplicateCookie })).status, 200);
    const beforeTransfer = await (await browser('/workspace', { cookie: targetSession })).json();
    assert.notEqual(beforeTransfer.user.chatgptLinked, true);
    assert.equal((await browser('/auth/chatgpt/finish', { cookie: binding, body: { transfer: true } })).status, 409);

    const moved = await browser('/auth/chatgpt/finish', { cookie: flow, body: { transfer: true } });
    assert.equal(moved.status, 204, await moved.clone().text());
    const registration = responseCookie(moved, 'study_chatgpt_registration');
    assert.ok(registration);
    const movedSession = responseCookie(moved, 'study_session') ?? targetSession;
    const linked = await (await browser('/workspace', { cookie: movedSession })).json();
    assert.equal(linked.user.id, target.id);
    assert.equal(linked.user.chatgptLinked, true);
    assert.equal(linked.providers.find((provider: { id: string }) => provider.id === 'chatgpt')?.enabled, true);
    assert.ok(linked.sessions.some((session: { id: string }) => session.id === historyId));
    assert.equal(await usersCount(), before - 1);
    assert.equal((await browser('/workspace', { cookie: duplicateCookie })).status, 401);

    assert.equal((await browser('/auth/logout', { cookie: movedSession, body: {} })).status, 204);
    const { cookie: signedIn } = await complete(await authorize({ cookie: registration, expectedClientId: codeClientId }));
    const returning = await (await browser('/workspace', { cookie: signedIn })).json();
    assert.equal(returning.user.id, target.id);
    assert.equal(returning.settings.provider.id, 'chatgpt');
    assert.ok(returning.sessions.some((session: { id: string }) => session.id === historyId));
  });

  await t.test('retains a ChatGPT-only workspace once it contains study data, even when transfer is requested', async () => {
    codeSubject = 'retain-populated-workspace-subject';
    codeEmail = 'retain-chatgpt@example.test';
    codeClientId = 'oaiapp_populated_workspace';
    const { cookie: populatedCookie } = await complete(await authorize());
    const populated = await (await browser('/workspace', { cookie: populatedCookie })).json();
    const { rows: [{ id: noteId }] } = await pool.query<{ id: string }>(
      "INSERT INTO notes(user_id,title) VALUES($1,'Keep this note') RETURNING id", [populated.user.id]);

    const registered = await browser('/auth/register', { body: { email: 'retain-target@example.test', password: 'test-fixture-password' } });
    assert.equal(registered.status, 201);
    const targetCookie = responseCookie(registered, 'study_session');
    assert.ok(targetCookie);
    const before = await usersCount();
    codeClientId = 'oaiapp_populated_workspace_transfer';
    const binding = await authorize({ cookie: targetCookie, link: true });
    const flow = binding + '; ' + targetCookie;
    const rejected = await browser('/auth/chatgpt/finish', { cookie: flow, body: {} });
    assert.equal(rejected.status, 409);
    assert.notEqual((await rejected.json()).code, 'chatgpt_empty_workspace');
    assert.equal((await browser('/auth/chatgpt/finish', { cookie: flow, body: { transfer: true } })).status, 409);

    const stillPopulated = await (await browser('/workspace', { cookie: populatedCookie })).json();
    assert.equal(stillPopulated.user.id, populated.user.id);
    assert.ok(stillPopulated.notes.some((note: { id: string }) => note.id === noteId));
    const target = await (await browser('/workspace', { cookie: targetCookie })).json();
    assert.notEqual(target.user.chatgptLinked, true);
    assert.equal(await usersCount(), before);
  });

  process.env.WEB_HOST = '0.0.0.0';
  assert.equal((await (await request('/siwc')).json()).available, false);
  assert.deepEqual(await (await request('/api/auth/chatgpt')).json(), { available: false });
  assert.throws(() => resolveProvider(selection, owner.id), /local Study AI/);
});
