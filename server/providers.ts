import { setTimeout as delay } from 'node:timers/promises';
import { providerIds, standardReasoningEfforts, type Funding, type ProviderCapabilities, type ProviderId, type ProviderInfo, type ProviderSelection } from '../shared/protocol';
import { HttpError } from './http.js';
import { cachedSiwcConnection, localPlanOrigin, refreshSiwcModels, siwcAccess } from './siwc.js';
import { planApi, planFailure, planHttpFailure, planReasoningEfforts, type PlanModel } from './siwc-oauth.js';

interface Config {
  name: string;
  models: string[];
  keyEnv: string;
  modelEnv: string;
  url: string;
  urlEnv?: string;
  funding: 'user-key' | 'local' | 'server-endpoint';
  acceptsUserKey?: boolean;
}

type StandardProviderId = Exclude<ProviderId, 'chatgpt'>;
const configs: Record<StandardProviderId, Config> = {
  openai: {
    name: 'OpenAI API', models: ['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol'],
    keyEnv: 'OPENAI_API_KEY', modelEnv: 'OPENAI_MODEL', url: 'https://api.openai.com/v1', funding: 'user-key',
  },
  anthropic: {
    name: 'Claude API', models: ['claude-haiku-5-5', 'claude-sonnet-5'],
    keyEnv: 'ANTHROPIC_API_KEY', modelEnv: 'ANTHROPIC_MODEL', url: 'https://api.anthropic.com/v1', funding: 'user-key',
  },
  gemini: {
    name: 'Gemini API', models: ['gemini-4-argon', 'gemini-4-hydrogen', 'gemini-3.8-flash'],
    keyEnv: 'GEMINI_API_KEY', modelEnv: 'GEMINI_MODEL', url: 'https://generativelanguage.googleapis.com/v1beta/openai', funding: 'user-key',
  },
  deepseek: {
    name: 'DeepSeek API', models: ['deepseek-flash', 'deepseek-v4-pro'],
    keyEnv: 'DEEPSEEK_API_KEY', modelEnv: 'DEEPSEEK_MODEL', url: 'https://api.deepseek.com', funding: 'user-key',
  },
  openrouter: {
    name: 'OpenRouter', models: ['openrouter/free'], keyEnv: 'OPENROUTER_API_KEY', modelEnv: 'OPENROUTER_MODEL',
    url: 'https://openrouter.ai/api/v1', funding: 'user-key',
  },
  ollama: {
    name: 'Ollama', models: ['gemma3:4b', 'qwen3:4b'], keyEnv: 'OLLAMA_API_KEY', modelEnv: 'OLLAMA_MODEL',
    url: '', urlEnv: 'OLLAMA_BASE_URL', funding: 'local',
  },
  lmstudio: {
    name: 'LM Studio', models: [], keyEnv: 'LMSTUDIO_API_KEY', modelEnv: 'LMSTUDIO_MODEL',
    url: '', urlEnv: 'LMSTUDIO_BASE_URL', funding: 'local',
  },
  compatible: {
    name: 'OpenAI-compatible', models: [], keyEnv: 'OPENAI_COMPATIBLE_API_KEY', modelEnv: 'OPENAI_COMPATIBLE_MODEL',
    url: '', urlEnv: 'OPENAI_COMPATIBLE_BASE_URL', funding: 'server-endpoint', acceptsUserKey: true,
  },
};

const modelPattern = /^[\w][\w.:/@+\-]{0,239}$/u;
const apiKeyPattern = /^[\x21-\x7e]{1,2048}$/u;
const maxResponseCharacters = 300_000;

function isCloudOllamaModel(id: ProviderId, model: string): boolean {
  return id === 'ollama' && /(?:[:-]cloud)(?:$|[\-_.:])/iu.test(model);
}

export class ProviderError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
    this.name = 'ProviderError';
  }
}

interface ResolvedProvider {
  id: ProviderId;
  name: string;
  url: string;
  model: string;
  key?: string;
  reasoningEffort?: ProviderSelection['reasoningEffort'];
  funding: Funding;
  studyContextCharacters: number;
  accountId?: string;
  chatgptConnectionId?: string;
}

export interface ModelMessage {
  role: 'user' | 'assistant';
  content: string;
}

function baseUrl(id: ProviderId, config: Config): string {
  const configured = config.urlEnv ? process.env[config.urlEnv]?.trim() : config.url;
  const value = configured || (id === 'compatible' ? process.env.LOCAL_AI_BASE_URL?.trim() : '');
  if (!value) return '';

  try {
    const url = new URL(value);
    const isHttp = ['https:', 'http:'].includes(url.protocol);
    if (!isHttp || url.username || url.password || url.search || url.hash) return '';
    // Ollama and LM Studio expect /v1. Accept a bare origin for these two runtimes.
    if ((id === 'ollama' || id === 'lmstudio') && url.pathname === '/') url.pathname = '/v1';
    return url.href.replace(/\/+$/u, '');
  } catch {
    return '';
  }
}

function endpointFunding(config: Config, url: string): Config['funding'] {
  if (config.funding !== 'local' || !url) return config.funding;
  const host = new URL(url).hostname;
  const onDevice = host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(host);
  return onDevice ? 'local' : 'server-endpoint';
}

export function supportsReasoning(id: ProviderId, model: string): boolean {
  if (id === 'openai') return /^(?:gpt-[56](?:[.-]|$)|o[134](?:[.-]|$))/u.test(model);
  if (id === 'anthropic') return /^(?:claude-haiku-5-5|claude-sonnet-5(?:-5)?)$/u.test(model);
  if (id === 'gemini') return /^gemini-[34](?:[.-]|$)/u.test(model);
  if (id === 'deepseek') return /^deepseek-(?:flash|v4-)/u.test(model);
  return false;
}

const contextWindowTokens: Record<string, number> = {
  'gpt-6-luna': 1_050_000, 'gpt-6.1-terra': 1_050_000, 'gpt-6.2-sol': 1_050_000,
  'claude-haiku-5-5': 1_000_000, 'claude-sonnet-5': 1_000_000,
  'gemini-4-argon': 1_000_000, 'gemini-4-hydrogen': 1_000_000,
  'deepseek-flash': 1_000_000, 'deepseek-v4-pro': 1_000_000,
};

function getCapabilities(id: ProviderId, model: string): ProviderCapabilities {
  return {
    text: true,
    streaming: true,
    structuredOutputs: 'validated',
    reasoningEffort: supportsReasoning(id, model),
    webSearch: false,
    imageUnderstanding: false,
    nativeFiles: false,
    toolCalling: false,
    multimodal: false,
    contextWindowTokens: Object.hasOwn(contextWindowTokens, model) ? contextWindowTokens[model] : undefined,
    studyContextCharacters: id !== 'chatgpt' && configs[id].urlEnv ? 11_000 : 30_000,
  };
}

export function getProviderCatalog(): ProviderInfo[] {
  return providerIds.filter((id): id is StandardProviderId => id !== 'chatgpt').map((id) => {
    const config = configs[id];
    const configuredModel = process.env[config.modelEnv]?.trim() ?? '';
    const models = [...new Set([configuredModel, ...config.models].filter((model) => modelPattern.test(model) && !isCloudOllamaModel(id, model)))];
    const defaultModel = models[0] ?? '';
    const requiresKey = config.funding === 'user-key';
    const hasServerKey = Boolean(process.env[config.keyEnv]?.trim());
    const url = baseUrl(id, config);
    return {
      id,
      name: config.name,
      models,
      defaultModel,
      enabled: Boolean(url && (!requiresKey || hasServerKey)),
      requiresKey,
      acceptsUserKey: requiresKey || Boolean(config.acceptsUserKey && url),
      funding: hasServerKey && requiresKey ? 'server-key' : endpointFunding(config, url),
      capabilities: getCapabilities(id, defaultModel),
      modelCapabilities: Object.fromEntries(models.map((model) => [model, getCapabilities(id, model)])),
    };
  });
}

function getPlanCapabilities(model?: PlanModel): ProviderCapabilities {
  const levels = model ? planReasoningEfforts(model) : [];
  return {
    ...getCapabilities('chatgpt', model?.id ?? ''),
    reasoningEffort: levels.length > 0,
    reasoningEfforts: levels,
    defaultReasoningEffort: model?.defaultReasoningEffort,
  };
}

export async function getAccountProviderCatalog(userId: string): Promise<ProviderInfo[]> {
  const catalog = getProviderCatalog();
  if (!localPlanOrigin()) return catalog;
  const connection = await cachedSiwcConnection(userId).catch(() => undefined);
  const models = connection?.models ?? [];
  const defaultModel = models[0]?.id ?? '';
  catalog.unshift({
    id: 'chatgpt', name: 'ChatGPT plan', funding: 'chatgpt-plan', enabled: Boolean(defaultModel),
    models: models.map(model => model.id), defaultModel, requiresKey: false, acceptsUserKey: false,
    ...(connection?.planEnabled ? { chatgptApproval: { connectionId: connection.id, granted: connection.contextApproved } } : {}),
    modelNames: Object.fromEntries(models.map(({ id, name }) => [id, name])),
    capabilities: getPlanCapabilities(models[0]),
    modelCapabilities: Object.fromEntries(models.map(model => [model.id, getPlanCapabilities(model)])),
  });
  return catalog;
}

export function resolveProvider(selection: ProviderSelection, accountId?: string, chatgptConnectionId?: string): ResolvedProvider {
  if (!providerIds.includes(selection.id)) throw new ProviderError('Select a supported AI provider.', 400);
  const { id } = selection;
  if (id === 'chatgpt') {
    if (!localPlanOrigin() || !accountId) throw new ProviderError('ChatGPT plan usage is available only on an enabled local Study AI instance.', 503);
    if (selection.apiKey) throw new ProviderError('Connect a ChatGPT plan in Settings to use this provider.', 400);
    const model = selection.model.trim();
    if (!modelPattern.test(model)) throw new ProviderError('Choose a model from the active ChatGPT account in Settings.', 400);
    return {
      id, name: 'ChatGPT plan', url: planApi, model, accountId, chatgptConnectionId, funding: 'chatgpt-plan',
      reasoningEffort: selection.reasoningEffort,
      studyContextCharacters: getCapabilities(id, model).studyContextCharacters,
    };
  }
  const config = configs[id];
  const url = baseUrl(id, config);
  const model = selection.model.trim() || process.env[config.modelEnv]?.trim() || config.models[0] || '';
  if (!url) throw new ProviderError(`Ask your instance administrator to configure ${config.name}.`, 503);
  if (!modelPattern.test(model)) throw new ProviderError(`Enter a valid model ID for ${config.name}.`, 400);
  if (isCloudOllamaModel(id, model)) {
    throw new ProviderError('Choose an installed local model for Ollama. Cloud models use a separate provider.', 422);
  }

  const userKey = selection.apiKey?.trim();
  if (userKey && config.funding !== 'user-key' && !config.acceptsUserKey) {
    throw new ProviderError(`${config.name} uses the credentials configured by this instance.`, 400);
  }
  if (userKey && !apiKeyPattern.test(userKey)) throw new ProviderError('Enter a valid API key.', 400);
  const key = userKey || process.env[config.keyEnv]?.trim();
  if (config.funding === 'user-key' && !key) {
    throw new ProviderError(`Connect an API key for ${config.name} in Settings first.`, 400);
  }

  let funding: Funding = endpointFunding(config, url);
  if (userKey) funding = 'user-key';
  else if (key && config.funding === 'user-key') funding = 'server-key';
  const reasoningEffort = standardReasoningEfforts.find(level => level === selection.reasoningEffort);

  return {
    id, name: config.name, url, model, key, funding,
    reasoningEffort: supportsReasoning(id, model) ? reasoningEffort : undefined,
    studyContextCharacters: getCapabilities(id, model).studyContextCharacters,
  };
}

function providerHeaders(provider: ResolvedProvider): Record<string, string> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (provider.id === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (provider.key) headers['x-api-key'] = provider.key;
  } else if (provider.key) {
    headers.authorization = `Bearer ${provider.key}`;
  }
  return headers;
}

function providerRequest(provider: ResolvedProvider, system: string, messages: ModelMessage[], responseSchema?: Record<string, unknown>) {
  const { id, model, reasoningEffort } = provider;
  if (id === 'chatgpt') {
    return {
      path: '/responses',
      body: { model, instructions: system, input: messages, store: false, stream: true, ...(reasoningEffort && { reasoning: { effort: reasoningEffort } }) },
    };
  }
  if (id === 'anthropic') {
    const effort = reasoningEffort ? { thinking: { type: 'adaptive' }, output_config: { effort: reasoningEffort } } : {};
    return { path: '/messages', body: { model, system, messages, stream: true, max_tokens: 4200, ...effort } };
  }

  const body: Record<string, unknown> = { model, messages: [{ role: 'system', content: system }, ...messages], stream: true };
  if (id === 'openai') {
    body.max_completion_tokens = 6500;
    body.response_format = { type: 'json_object' };
  } else {
    body.max_tokens = 4200;
  }
  if (id === 'deepseek') {
    body.response_format = { type: 'json_object' };
    if (!reasoningEffort && supportsReasoning(id, model)) body.reasoning_effort = 'none';
  }
  if (id === 'ollama') {
    body.response_format = responseSchema
      ? { type: 'json_schema', json_schema: { name: 'study_tutor', schema: responseSchema } }
      : { type: 'json_object' };
    body.temperature = 0.25;
    // Boolean-only Qwen 3 models can spend most of a small completion budget on hidden thinking.
    if (/(?:^|\/)qwen3(?::|$)/u.test(model)) body.reasoning_effort = 'none';
  }
  if (reasoningEffort) body.reasoning_effort = reasoningEffort;
  return { path: '/chat/completions', body };
}

function checkedResponse(response: Response, provider: ResolvedProvider) {
  if (response.ok) return;
  void response.body?.cancel().catch(() => undefined);
  switch (response.status) {
    case 400:
    case 404:
    case 422:
      throw new ProviderError(`${provider.name} rejected this request or model. Check the model ID and its capabilities.`, 422);
    case 401:
    case 403:
      throw new ProviderError(`${provider.name} denied access. Check your API key and model permissions.`, 422);
    case 402:
      throw new ProviderError(`${provider.name} requires available credits for this model.`, 422);
    case 429:
      throw new ProviderError(`${provider.name} rate or quota limit reached.`, 429);
    default:
      throw new ProviderError(`${provider.name} returned an upstream error (${response.status}).`);
  }
}

type ApiEvent = {
  type?: string;
  error?: unknown;
  code?: unknown;
  response?: {
    error?: { code?: unknown };
    incomplete_details?: { reason?: unknown };
    output?: { type?: string; role?: string; content?: { type?: string; text?: unknown }[] }[];
  };
  choices?: { delta?: { content?: unknown }; message?: { content?: unknown }; finish_reason?: string }[];
  delta?: string | { type?: string; text?: unknown };
  content?: { type?: string; text?: unknown }[];
  data?: { id?: unknown }[];
};

class ResponseStreamInterrupted extends Error {}

function parseEvent(data: string): ApiEvent | null {
  if (data === '[DONE]') return null;
  try {
    return JSON.parse(data) as ApiEvent | null;
  } catch {
    throw new ProviderError('The model service returned an invalid response.');
  }
}

async function* responseEvents(response: Response, allowUnterminatedEvent = false): AsyncGenerator<string> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = '';
  let trailingCR = false;
  let data: string[] = [];
  let eventSize = 0;

  try {
    while (true) {
      const chunk = await reader.read().catch(cause => { throw new ResponseStreamInterrupted('The response connection closed.', { cause }); });
      if (chunk.done && !allowUnterminatedEvent) break;
      const decoded = decoder.decode(chunk.value, { stream: !chunk.done });
      if (decoded) {
        const text = trailingCR ? decoded.replace(/^\n/u, '') : decoded;
        trailingCR = decoded.endsWith('\r');
        buffer += text.replace(/\r\n?/gu, '\n');
      }
      if (chunk.done && buffer) buffer += '\n';
      let start = 0;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        if (newline - start > maxResponseCharacters) throw new ProviderError('The model service returned an oversized event.');
        const line = buffer.slice(start, newline);
        if (line.startsWith('data:')) {
          const value = line.slice(5).replace(/^ /u, '');
          eventSize += value.length + 1;
          if (eventSize > maxResponseCharacters) throw new ProviderError('The model service returned an oversized event.');
          data.push(value);
        } else if (line.length === 0 && data.length) {
          yield data.join('\n');
          data = [];
          eventSize = 0;
        }
        start = newline + 1;
        newline = buffer.indexOf('\n', start);
      }
      buffer = buffer.slice(start);
      if (buffer.length > maxResponseCharacters) throw new ProviderError('The model service returned an oversized event.');
      if (chunk.done) break;
    }
    if (allowUnterminatedEvent && data.length) yield data.join('\n');
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function readChatGPTStream(response: Response, onText?: (delta: string) => void): Promise<string> {
  const mediaType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  // The direct ChatGPT route can omit Content-Type. The event reader still requires response.completed.
  if (mediaType && mediaType !== 'text/event-stream') {
    void response.body?.cancel().catch(() => undefined);
    throw new ProviderError('ChatGPT returned an unexpected response format. Try the request again.');
  }

  let content = '';
  for await (const data of responseEvents(response)) {
    if (data === '[DONE]') break;
    const event = parseEvent(data);
    if (!event || typeof event !== 'object' || (typeof event.type !== 'string' && !event.error)) {
      throw new ProviderError('ChatGPT returned an invalid response event. Try the request again.');
    }
    if (event.type === 'response.failed' || event.type === 'error' || event.error) {
      const code = event.response?.error?.code ?? event.code;
      throw planFailure(0, typeof code === 'string' ? code : undefined);
    }
    if (event.type === 'response.incomplete') {
      const reason = event.response?.incomplete_details?.reason;
      if (reason === 'max_output_tokens') throw new ProviderError('ChatGPT reached its output limit. Try asking for a shorter reply.');
      if (reason === 'content_filter') throw new ProviderError('ChatGPT stopped the reply due to a content restriction.');
      throw new ProviderError('ChatGPT stopped before finishing the reply. Try the request again.');
    }
    if (event.type === 'response.completed') {
      if (!content.trim()) {
        const output = event.response?.output;
        content = Array.isArray(output) ? output.flatMap(item => item?.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)
          ? item.content.flatMap(part => part?.type === 'output_text' && typeof part.text === 'string' ? [part.text] : [])
          : []).join('') : '';
        if (!content.trim()) throw new ProviderError('ChatGPT returned no tutor text. Choose a different model.');
        onText?.(content);
      }
      return content;
    }
    const delta = contentFor('chatgpt', event, true);
    if (!delta) continue;
    content += delta;
    if (content.length > maxResponseCharacters) throw new ProviderError('The model response exceeded the allowed size.');
    onText?.(delta);
  }
  throw new ResponseStreamInterrupted('The response stream ended before completion.');
}

function contentFor(id: ProviderId, event: ApiEvent, stream: boolean): string {
  if (id === 'anthropic') {
    if (!stream) {
      return Array.isArray(event.content)
        ? event.content.filter((block) => block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('')
        : '';
    }
    return event.type === 'content_block_delta' && typeof event.delta === 'object' && event.delta?.type === 'text_delta' && typeof event.delta.text === 'string'
      ? event.delta.text
      : '';
  }
  if (id === 'chatgpt') {
    return event.type === 'response.output_text.delta' && typeof event.delta === 'string' ? event.delta : '';
  }
  const choice = event.choices?.[0];
  const content = stream ? choice?.delta?.content : choice?.message?.content;
  return typeof content === 'string' ? content : '';
}

function withTimeout(duration: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(duration);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function fetchProvider(provider: ResolvedProvider, path: string, options: RequestInit): Promise<Response> {
  try {
    const headers = providerHeaders(provider);
    if (provider.id === 'chatgpt') {
      const { accessToken } = await siwcAccess(provider.accountId!, provider.model, options.signal ?? undefined, provider.chatgptConnectionId, provider.reasoningEffort);
      headers.authorization = 'Bearer ' + accessToken;
      headers.accept = 'text/event-stream';
    }
    const response = await fetch(`${provider.url}${path}`, { ...options, redirect: 'error', headers });
    if (provider.id === 'chatgpt') {
      if (!response.ok) throw await planHttpFailure(response);
    } else checkedResponse(response, provider);
    return response;
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    if (error instanceof ProviderError || error instanceof HttpError) throw error;
    throw new ProviderError(`Could not reach ${provider.name}. Check its connection and try again.`);
  }
}

export async function generate(
  provider: ResolvedProvider,
  system: string,
  messages: ModelMessage[],
  onText?: (delta: string) => void,
  signal?: AbortSignal,
  responseSchema?: Record<string, unknown>,
): Promise<string> {
  const { path, body } = providerRequest(provider, system, messages, responseSchema);
  const requestSignal = withTimeout(120_000, signal);
  const request = { method: 'POST', body: JSON.stringify(body), signal: requestSignal };
  if (provider.id === 'chatgpt') {
    let outputStarted = false;
    const forward = (delta: string) => {
      outputStarted = true;
      onText?.(delta);
    };
    for (let attempt = 0; ; attempt++) {
      requestSignal.throwIfAborted();
      const response = await fetchProvider(provider, path, request);
      try {
        return await readChatGPTStream(response, forward);
      } catch (error) {
        requestSignal.throwIfAborted();
        if (!(error instanceof ResponseStreamInterrupted)) throw error;
        if (outputStarted || attempt > 0) {
          const requestId = response.headers.get('x-request-id');
          console.warn('ChatGPT response stream ended early', /^[\w-]{1,128}$/u.test(requestId ?? '') ? requestId : '');
          throw new ProviderError('The ChatGPT connection closed before the reply finished. Try sending the request again.');
        }
        await delay(350, undefined, { signal: requestSignal }).catch(error => { throw requestSignal.reason ?? error; });
      }
    }
  }
  const response = await fetchProvider(provider, path, request);
  let content = '';
  const streaming = response.headers.get('content-type')?.toLowerCase().includes('text/event-stream');
  if (streaming) {
    // Preserve support for compatible providers that close after the final data line.
    for await (const data of responseEvents(response, true)) {
      if (data === '[DONE]') break;
      const event = parseEvent(data);
      if (!event) continue;
      if (event.error || event.type === 'error' || event.choices?.[0]?.finish_reason === 'error') {
        throw new ProviderError(`${provider.name} could not finish the response.`);
      }
      const delta = contentFor(provider.id, event, true);
      if (!delta) continue;
      content += delta;
      if (content.length > maxResponseCharacters) throw new ProviderError('The model response exceeded the allowed size.');
      onText?.(delta);
    }
  } else {
    const data = await response.text();
    if (data.length > maxResponseCharacters) throw new ProviderError('The model response exceeded the allowed size.');
    const event = parseEvent(data);
    if (!event || event.error) throw new ProviderError(`${provider.name} could not complete the request.`);
    content = contentFor(provider.id, event, false);
    onText?.(content);
  }
  if (!content.trim()) throw new ProviderError(`${provider.name} returned no tutor text. Choose a different model or reasoning effort.`);
  return content;
}

export async function getProviderModels(id: ProviderId, apiKey?: string, signal?: AbortSignal, accountId?: string): Promise<string[]> {
  if (id === 'chatgpt') {
    if (!accountId || apiKey) throw new ProviderError('Connect a ChatGPT plan in Settings to load these models.', 400);
    return (await refreshSiwcModels(accountId)).map(model => model.id);
  }
  const config = configs[id];
  const provider = resolveProvider({ id, model: config?.models[0] || 'model-discovery', apiKey });
  const response = await fetchProvider(provider, '/models', { method: 'GET', signal: withTimeout(10_000, signal) });
  const data = await response.text();
  if (data.length > 3_000_000) throw new ProviderError('The remote model list exceeded the allowed size.');
  const event = parseEvent(data);
  if (!Array.isArray(event?.data)) throw new ProviderError('The model service returned an invalid model list.');
  const names = event.data.flatMap((entry) => typeof entry?.id === 'string' && modelPattern.test(entry.id) && !isCloudOllamaModel(id, entry.id) ? [entry.id] : []);
  return [...new Set(names)].sort().slice(0, 500);
}
