import assert from 'node:assert/strict';
import test from 'node:test';
import { z } from 'zod';
import { generate, ProviderError, resolveProvider, type GenerationOptions } from '../server/providers.js';
import type { ProviderId } from '../shared/protocol.js';

const turn = [{ role: 'user' as const, content: 'Fixture question' }];
const answer = { text: 'Fixture answer', items: [] };
const content = JSON.stringify(answer);
const privateDetail = 'private provider detail';
const schema = z.toJSONSchema(z.object({
  text: z.string().min(1).max(140),
  items: z.array(z.discriminatedUnion('type', [
    z.object({ type: z.literal('example'), title: z.string().optional() }),
    z.object({ type: z.literal('tip'), description: z.string().optional() }),
  ])),
  comment: z.string().optional(),
}));

function sse(...frames: (object | string)[]) {
  return new Response(frames.map(frame => 'data: ' + (typeof frame === 'string' ? frame : JSON.stringify(frame)) + '\n\n').join(''), {
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

function delta(content: string) { return { choices: [{ delta: { content } }] }; }
function finish(finish_reason = 'stop') { return { choices: [{ delta: {}, finish_reason }] }; }
function full(content: string, finish_reason = 'stop') { return Response.json({ choices: [{ message: { content }, finish_reason }] }); }

function failure(category: ProviderError['category']) {
  return (error: unknown) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.category, category);
    assert.equal(error.retryCount, 0);
    assert.ok(!error.message.includes(privateDetail));
    return true;
  };
}

test('provider adapters require a successful protocol completion and use their declared output modes', async (t) => {
  const previous = { ...process.env };
  Object.assign(process.env, {
    LMSTUDIO_BASE_URL: 'http://127.0.0.1:1234',
    LMSTUDIO_MODEL: 'grammar-model',
    LMSTUDIO_STRUCTURED_OUTPUTS: 'true',
    OLLAMA_BASE_URL: 'http://127.0.0.1:11434',
  });
  delete process.env.OLLAMA_API_KEY;
  delete process.env.LMSTUDIO_API_KEY;
  t.after(() => { process.env = previous; });
  let respond: () => Response = () => full(content);
  const requests: { url: URL; body: Record<string, any>; headers: Headers }[] = [];
  t.mock.method(globalThis, 'fetch', async (resource: string, init?: RequestInit) => {
    requests.push({ url: new URL(resource), body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) });
    return respond();
  });

  const send = (id: Exclude<ProviderId, 'chatgpt'>, model: string, options: GenerationOptions = { responseSchema: schema }) => {
    const provider = resolveProvider({ id, model, apiKey: id === 'ollama' || id === 'lmstudio' ? undefined : 'fixture-key',
      ...(id === 'anthropic' && model === 'claude-sonnet-5' && { reasoningEffort: 'low' }) });
    return generate(provider, 'Respond in JSON.', turn, undefined, undefined, options);
  };

  await t.test('OpenAI enforces strict schema format, normalizes native nullable placeholders and captures usage', async () => {
    const native = JSON.stringify({ text: 'Fixture answer', items: [{ type: 'example', title: null }], comment: null });
    respond = () => sse(delta(native), finish(), { choices: [], usage: { prompt_tokens: 14, completion_tokens: 19, total_tokens: 33 } }, '[DONE]');
    const result = await send('openai', 'gpt-6-luna', { responseSchema: schema, maxOutputTokens: 48 });
    const request = requests.at(-1)!;
    assert.equal(request.url.href, 'https://api.openai.com/v1/chat/completions');
    assert.equal(request.headers.get('authorization'), 'Bearer fixture-key');
    assert.equal(request.body.max_completion_tokens, 48);
    assert.deepEqual(request.body.stream_options, { include_usage: true });
    assert.equal(request.body.response_format.type, 'json_schema');
    assert.equal(request.body.response_format.json_schema.strict, true);
    const sent = request.body.response_format.json_schema.schema;
    assert.equal(sent.additionalProperties, false);
    assert.deepEqual(sent.required, ['text', 'items', 'comment']);
    assert.deepEqual(sent.properties.comment.anyOf, [{ type: 'string' }, { type: 'null' }]);
    assert.deepEqual(sent.properties.items.items.anyOf[0].properties.type.enum, ['example']);
    assert.deepEqual(JSON.parse(result.text), { text: 'Fixture answer', items: [{ type: 'example' }] });
    assert.equal(result.completion, 'completed');
    assert.deepEqual(result.usage, { inputTokens: 14, outputTokens: 19, totalTokens: 33 });
  });

  await t.test('OpenAI accepts non-streamed natural stops and uses JSON-object or prompt fallback for other models', async () => {
    respond = () => full(content);
    const result = await send('openai', 'gpt-4-turbo');
    assert.deepEqual(JSON.parse(result.text), answer);
    assert.equal(result.usage, undefined);
    assert.deepEqual(requests.at(-1)?.body.response_format, { type: 'json_object' });
    await send('openai', 'unlisted-model');
    assert.equal(requests.at(-1)?.body.response_format, undefined);
    respond = () => Response.json({ choices: [{ message: { content } }] });
    await assert.rejects(send('openai', 'gpt-4-turbo'), failure('provider_incomplete'));
  });

  await t.test('Anthropic uses Messages API schema, separate effort, and message_stop', async () => {
    respond = () => sse(
      { type: 'message_start', message: { usage: { input_tokens: 12, cache_creation_input_tokens: 3, cache_read_input_tokens: 4, output_tokens: 1 } } },
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: privateDetail } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: content } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 21 } },
      { type: 'message_stop' },
    );
    const result = await send('anthropic', 'claude-sonnet-5');
    const request = requests.at(-1)!;
    assert.equal(request.url.pathname, '/v1/messages');
    assert.equal(request.headers.get('x-api-key'), 'fixture-key');
    assert.equal(request.headers.get('authorization'), null);
    assert.equal(request.body.output_config.effort, 'low');
    assert.equal(request.body.output_config.format.type, 'json_schema');
    assert.deepEqual(request.body.output_config.format.schema.required, ['text', 'items']);
    assert.deepEqual(request.body.output_config.format.schema.properties.comment, { type: 'string' });
    assert.equal(result.text, content);
    assert.deepEqual(result.usage, { inputTokens: 19, outputTokens: 21, totalTokens: 40 });

    respond = () => Response.json({ content: [{ type: 'text', text: content }], stop_reason: 'end_turn' });
    assert.equal((await send('anthropic', 'older-claude-model')).text, content);
    assert.equal(requests.at(-1)?.body.output_config, undefined);
    respond = () => sse({ type: 'content_block_delta', delta: { type: 'text_delta', text: content } }, { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, '[DONE]');
    await assert.rejects(send('anthropic', 'claude-sonnet-5'), failure('provider_incomplete'));
  });

  await t.test('Gemini keeps the compatibility endpoint and explicitly requires a successful finish reason', async () => {
    respond = () => sse(delta(content), finish());
    assert.equal((await send('gemini', 'gemini-4-hydrogen')).text, content);
    const request = requests.at(-1)!;
    assert.equal(request.url.pathname, '/v1beta/openai/chat/completions');
    assert.equal(request.body.response_format.type, 'json_schema');
    respond = () => sse(delta(content), '[DONE]');
    await assert.rejects(send('gemini', 'gemini-4-hydrogen'), failure('provider_incomplete'));
  });

  await t.test('Ollama and opted-in LM Studio use a schema, with prompt fallback for other models', async () => {
    respond = () => sse(delta(content), finish(), '[DONE]');
    assert.equal((await send('ollama', 'gemma3:4b')).text, content);
    assert.deepEqual(requests.at(-1)?.body.response_format.json_schema.schema, schema);
    assert.equal(requests.at(-1)?.url.pathname, '/v1/chat/completions');
    respond = () => sse(delta(content), finish());
    assert.equal((await send('lmstudio', 'grammar-model')).text, content);
    assert.equal(requests.at(-1)?.body.response_format.type, 'json_schema');
    assert.equal((await send('lmstudio', 'another-installed-model')).text, content);
    assert.equal(requests.at(-1)?.body.response_format, undefined);
  });

  await t.test('DeepSeek uses JSON object mode and OpenRouter handles a repeated terminal accounting frame', async () => {
    respond = () => sse(delta(content), { ...finish(), usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } }, '[DONE]');
    assert.equal((await send('deepseek', 'deepseek-flash')).usage?.totalTokens, 8);
    assert.deepEqual(requests.at(-1)?.body.response_format, { type: 'json_object' });
    respond = () => sse(delta(content), finish(), { ...finish(), usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } }, '[DONE]');
    assert.equal((await send('openrouter', 'openrouter/free')).usage?.totalTokens, 8);
    assert.equal(requests.at(-1)?.body.response_format, undefined);
  });

  await t.test('rejects output limits, refusals, filtering, explicit aborts, and provider errors', async () => {
    const cases: [Exclude<ProviderId, 'chatgpt'>, string, () => Response, ProviderError['category']][] = [
      ['openai', 'gpt-6-luna', () => sse(delta(content), finish('length'), '[DONE]'), 'provider_token_limit'],
      ['openai', 'gpt-6-luna', () => sse({ choices: [{ delta: { refusal: privateDetail } }] }, finish(), '[DONE]'), 'provider_refused'],
      ['openai', 'gpt-6-luna', () => sse(delta(content), finish('content_filter'), '[DONE]'), 'provider_filtered'],
      ['deepseek', 'deepseek-flash', () => sse(delta(content), finish('aborted'), '[DONE]'), 'provider_cancelled'],
      ['deepseek', 'deepseek-flash', () => sse(delta(content), finish('insufficient_system_resource'), '[DONE]'), 'provider_error'],
      ['openrouter', 'openrouter/free', () => sse(delta(content), { error: { message: privateDetail }, ...finish('error') }, '[DONE]'), 'provider_error'],
      ['anthropic', 'claude-sonnet-5', () => sse({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } }, { type: 'message_stop' }), 'provider_token_limit'],
      ['anthropic', 'claude-sonnet-5', () => Response.json({ stop_reason: 'refusal', content: [{ type: 'text', text: privateDetail }] }), 'provider_refused'],
      ['openai', 'gpt-6-luna', () => sse('invalid JSON: ' + privateDetail, '[DONE]'), 'provider_error'],
      ['openai', 'gpt-6-luna', () => new Response(privateDetail, { status: 429 }), 'usage_limit_exceeded'],
    ];
    for (const [provider, model, response, category] of cases) {
      respond = response;
      await assert.rejects(send(provider, model), failure(category));
    }
  });

  await t.test('loses completion when disconnected after a preview, with no generic retry', async () => {
    const provider = resolveProvider({ id: 'openai', model: 'gpt-6-luna', apiKey: 'fixture-key' });
    const preview: string[] = [];
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const partial = '{"text":"An unfinished answer';
    respond = () => new Response(new ReadableStream<Uint8Array>({
      start(stream) {
        controller = stream;
        stream.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(delta(partial)) + '\n\n'));
      },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
    const before = requests.length;
    await assert.rejects(generate(provider, 'Respond in JSON.', turn, value => {
      preview.push(value);
      controller.error(new Error(privateDetail));
    }), failure('provider_incomplete'));
    assert.deepEqual(preview, [partial]);
    assert.equal(requests.length - before, 1);

    respond = () => sse(delta(content), '[DONE]');
    await assert.rejects(send('openai', 'gpt-6-luna'), failure('provider_incomplete'));
    respond = () => sse(delta(content), finish());
    await assert.rejects(send('openai', 'gpt-6-luna'), failure('provider_incomplete'));
  });

  await t.test('cancels the upstream reader and discards its partial output', async () => {
    const provider = resolveProvider({ id: 'openai', model: 'gpt-6-luna', apiKey: 'fixture-key' });
    const controller = new AbortController();
    let cancelled = false;
    respond = () => new Response(new ReadableStream({
      start(stream) { stream.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(delta(content)) + '\n\n')); },
      cancel() { cancelled = true; },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
    await assert.rejects(
      generate(provider, 'Respond in JSON.', turn, () => controller.abort(new Error(privateDetail)), controller.signal),
      failure('provider_cancelled'),
    );
    assert.equal(cancelled, true);
  });
});
