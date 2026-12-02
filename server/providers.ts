import { setTimeout as delay } from 'node:timers/promises';
import { providerIds, standardReasoningEfforts, type Funding, type ProviderCapabilities, type ProviderId, type ProviderInfo, type ProviderSelection } from '../shared/protocol';
import { HttpError } from './http.js';
import { assertInferenceAllowed, canUseSharedInference, reserveInference } from './inference-access.js';
import { schemaForProvider, unpackSchemaOptionals } from './provider-output.js';
import { cachedSiwcConnection, localPlanOrigin, refreshSiwcModels, siwcAccess } from './siwc.js';
import { planApi, planFailure, planHttpFailure, planModelSchema, planReasoningEfforts, type PlanModel } from './siwc-oauth.js';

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

export type ProviderErrorCategory = 'provider_error' | 'provider_incomplete' | 'provider_token_limit'
  | 'provider_refused' | 'provider_filtered' | 'provider_cancelled' | 'provider_timeout'
  | 'inference_not_authorized' | 'usage_limit_exceeded';

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status = 502,
    readonly category: ProviderErrorCategory = 'provider_error',
    readonly retryCount = 0,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export interface ResolvedProvider {
  id: ProviderId;
  name: string;
  url: string;
  model: string;
  key?: string;
  reasoningEffort?: ProviderSelection['reasoningEffort'];
  funding: Funding;
  studyContextCharacters: number;
  capabilities: ProviderCapabilities;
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

const openAiContexts: Record<string, number> = {
  'gpt-6-luna': 1_050_000,
  'gpt-6.1-terra': 1_050_000,
  'gpt-6.1-sol': 1_050_000,
  'gpt-6.2-sol': 1_050_000,
  'gpt-6.2-astra': 1_050_000,
};
const contextWindowByProvider: Partial<Record<ProviderId, Record<string, number>>> = {
  openai: openAiContexts,
  chatgpt: openAiContexts,
  anthropic: {
    'claude-haiku-5-5': 1_000_000, 'claude-sonnet-5': 1_000_000, 'claude-sonnet-5-5': 1_000_000,
  },
  gemini: {
    'gemini-4-argon': 1_000_000, 'gemini-4-hydrogen': 1_000_000, 'gemini-3.8-flash': 1_000_000,
  },
  deepseek: {
    'deepseek-flash': 1_000_000, 'deepseek-v4-pro': 1_000_000,
  },
};

function structuredOutputs(id: ProviderId, model: string, url?: string): ProviderCapabilities['structuredOutputs'] {
  // Only the configured cloud endpoint and documented model families qualify.
  if (id === 'openai') {
    if (Object.hasOwn(openAiContexts, model)
      || /^(?:gpt-5(?:\.\d+)?(?:-mini|-nano)?|gpt-4o(?:-mini)?|o1|o3(?:-mini)?|o4-mini)(?:-\d{4}-\d{2}-\d{2})?$/u.test(model)
      && model !== 'gpt-4o-2024-05-13') return 'json-schema';
    if (/^gpt-(?:4(?:-turbo|-1106-preview|-0125-preview)(?:-|$)|3\.5-turbo(?:-|$))/u.test(model)) return 'json-object';
  }
  if (id === 'anthropic' && /^claude-(?:haiku-(?:4-5|5-5)|(?:sonnet|opus)-(?:4-(?:5|6|7|8)|5))(?:-|$)/u.test(model)) return 'json-schema';
  if (id === 'gemini' && /^gemini-(?:2\.5-(?:flash|pro)|3(?:[.-]|$)|4-(?:argon|hydrogen))(?:[\w.-]*)$/u.test(model)) return 'json-schema';
  if (id === 'deepseek' && /^(?:deepseek-chat|deepseek-reasoner|deepseek-flash|deepseek-v4-[\w-]+)$/u.test(model)) return 'json-object';
  if (id === 'ollama' && url && !isCloudOllamaModel(id, model)) return 'json-schema';
  // LM Studio support depends on the installed model and inference engine.
  if (id === 'lmstudio' && url && model && model === process.env.LMSTUDIO_MODEL?.trim()
    && process.env.LMSTUDIO_STRUCTURED_OUTPUTS === 'true') return 'json-schema';
  return 'prompt-json';
}

function getCapabilities(id: ProviderId, model: string, url?: string): ProviderCapabilities {
  const windows = contextWindowByProvider[id];
  return {
    text: true,
    streaming: true,
    structuredOutputs: structuredOutputs(id, model, url),
    reasoningEffort: supportsReasoning(id, model),
    webSearch: false,
    imageUnderstanding: false,
    nativeFiles: false,
    toolCalling: false,
    multimodal: false,
    contextWindowTokens: windows && Object.hasOwn(windows, model) ? windows[model] : undefined,
    studyContextCharacters: id !== 'chatgpt' && configs[id].urlEnv ? 11_000 : 30_000,
  };
}

export function getProviderCatalog(sharedAllowed = true): ProviderInfo[] {
  return providerIds.filter((id): id is StandardProviderId => id !== 'chatgpt').map((id) => {
    const config = configs[id];
    const configuredModel = process.env[config.modelEnv]?.trim() ?? '';
    const models = [...new Set([configuredModel, ...config.models].filter((model) => modelPattern.test(model) && !isCloudOllamaModel(id, model)))];
    const defaultModel = models[0] ?? '';
    const requiresKey = config.funding === 'user-key';
    const hasServerKey = Boolean(process.env[config.keyEnv]?.trim());
    const url = baseUrl(id, config);
    const funding = hasServerKey && requiresKey ? 'server-key' : endpointFunding(config, url);
    return {
      id,
      name: config.name,
      models,
      defaultModel,
      enabled: Boolean(url && (!requiresKey || hasServerKey) && (sharedAllowed || funding === 'user-key')),
      requiresKey,
      acceptsUserKey: requiresKey || Boolean(config.acceptsUserKey && url && sharedAllowed),
      funding,
      capabilities: getCapabilities(id, defaultModel, url),
      modelCapabilities: Object.fromEntries(models.map((model) => [model, getCapabilities(id, model, url)])),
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
  const catalog = getProviderCatalog(await canUseSharedInference(userId));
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
      capabilities: getCapabilities(id, model),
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
  if (selection.credentialSource === 'instance' && userKey) {
    throw new ProviderError('Choose either your own API key or instance-managed access.', 400);
  }
  if (selection.credentialSource === 'user' && !userKey) {
    throw new ProviderError(`Reconnect your API key for ${config.name} in Settings.`, 403, 'inference_not_authorized');
  }
  const key = userKey || process.env[config.keyEnv]?.trim();
  if (config.funding === 'user-key' && !key) {
    throw new ProviderError(`Connect an API key for ${config.name} in Settings first.`, 400);
  }

  let funding: Funding = endpointFunding(config, url);
  if (userKey && config.funding === 'user-key') funding = 'user-key';
  else if (key && config.funding === 'user-key') funding = 'server-key';
  if (!userKey && (config.funding === 'user-key' || config.acceptsUserKey) && selection.credentialSource !== 'instance') {
    throw new ProviderError(`Choose instance-managed access or reconnect your API key for ${config.name} in Settings.`, 403, 'inference_not_authorized');
  }
  const reasoningEffort = standardReasoningEfforts.find(level => level === selection.reasoningEffort);
  const capabilities = getCapabilities(id, model, url);

  return {
    id, name: config.name, url, model, key, funding, accountId, capabilities,
    reasoningEffort: supportsReasoning(id, model) ? reasoningEffort : undefined,
    studyContextCharacters: capabilities.studyContextCharacters,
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

export function defaultOutputTokens(id: ProviderId, contextWindowTokens?: number): number {
  return (id === 'openai' || id === 'chatgpt') && contextWindowTokens ? 6500 : 4200;
}

export function serializeProviderSchema(provider: ResolvedProvider, schema: Record<string, unknown>): Record<string, unknown> | undefined {
  return provider.capabilities.structuredOutputs === 'json-schema' ? schemaForProvider(provider.id, schema) : undefined;
}

function providerRequest(provider: ResolvedProvider, system: string, messages: ModelMessage[], maxOutputTokens: number, schema?: Record<string, unknown>) {
  const { id, model, reasoningEffort } = provider;
  if (id === 'chatgpt') {
    // The ChatGPT plan preview rejects the API-key Responses max_output_tokens field.
    return {
      path: '/responses',
      body: { model, instructions: system, input: messages, store: false, stream: true,
        ...(reasoningEffort && { reasoning: { effort: reasoningEffort } }) },
    };
  }
  if (id === 'anthropic') {
    const outputConfig = {
      ...(reasoningEffort && { effort: reasoningEffort }),
      ...(schema && { format: { type: 'json_schema', schema } }),
    };
    return {
      path: '/messages',
      body: {
        model, system, messages, stream: true, max_tokens: maxOutputTokens,
        ...(reasoningEffort && { thinking: { type: 'adaptive' } }),
        ...(Object.keys(outputConfig).length && { output_config: outputConfig }),
      },
    };
  }

  const body: Record<string, unknown> = {
    model, messages: [{ role: 'system', content: system }, ...messages], stream: true,
    [id === 'openai' ? 'max_completion_tokens' : 'max_tokens']: maxOutputTokens,
  };
  if (id === 'openai' || id === 'ollama') body.stream_options = { include_usage: true };
  if (schema) {
    body.response_format = { type: 'json_schema', json_schema: { name: 'study_tutor', schema,
      ...((id === 'openai' || id === 'gemini') && { strict: true }) } };
  } else if (provider.capabilities.structuredOutputs !== 'prompt-json') {
    body.response_format = { type: 'json_object' };
  }
  if (id === 'deepseek' && !reasoningEffort && supportsReasoning(id, model)) body.reasoning_effort = 'none';
  if (id === 'ollama') {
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
      throw new ProviderError(`${provider.name} rate or quota limit reached.`, 429, 'usage_limit_exceeded');
    default:
      throw new ProviderError(`${provider.name} returned an upstream error (${response.status}).`);
  }
}

type ApiUsage = {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  input_tokens?: unknown;
  output_tokens?: unknown;
  total_tokens?: unknown;
  cache_creation_input_tokens?: unknown;
  cache_read_input_tokens?: unknown;
};

type TextBlock = { type?: string; text?: unknown; refusal?: unknown };
type ChatCompletionChoice = {
  delta?: { content?: unknown; refusal?: unknown };
  message?: { content?: unknown; refusal?: unknown };
  finish_reason?: unknown;
};
type ApiEvent = {
  type?: string;
  error?: unknown;
  code?: unknown;
  response?: {
    status?: string;
    error?: { code?: unknown };
    incomplete_details?: { reason?: unknown };
    output?: { type?: string; role?: string; content?: TextBlock[]; summary?: TextBlock[] }[];
    usage?: ApiUsage;
  };
  choices?: ChatCompletionChoice[];
  delta?: string | { type?: string; text?: unknown; stop_reason?: unknown };
  text?: unknown;
  output_index?: unknown;
  summary_index?: unknown;
  part?: TextBlock;
  content?: TextBlock[];
  stop_reason?: unknown;
  message?: { usage?: ApiUsage };
  usage?: ApiUsage;
  data?: { id?: unknown }[];
};

export interface GenerationUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface GenerationResult {
  text: string;
  completion: 'completed';
  usage?: GenerationUsage;
  retryCount: number;
}

export interface GenerationOptions {
  responseSchema?: Record<string, unknown>;
  maxOutputTokens?: number;
  timeoutMs?: number;
  /** Latest cumulative text from the provider's public reasoning summary. */
  onReasoningSummary?: (text: string) => void;
}

class ResponseStreamInterrupted extends Error {}

const doneEvent = '[DONE]';

function parseEvent(data: string): ApiEvent {
  try {
    const event: unknown = JSON.parse(data);
    if (event && typeof event === 'object' && !Array.isArray(event)) return event as ApiEvent;
  } catch {
    // Avoid leaking the provider payload.
  }
  throw new ProviderError('The model service returned an invalid response event.');
}

async function* responseEvents(response: Response, signal: AbortSignal, allowUnterminatedEvent = false): AsyncGenerator<string> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = '';
  let trailingCR = false;
  let data: string[] = [];
  let eventSize = 0;
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });

  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read().catch(cause => { throw new ResponseStreamInterrupted('The response connection closed.', { cause }); });
      signal.throwIfAborted();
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
          signal.throwIfAborted();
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
    if (allowUnterminatedEvent && data.length) {
      signal.throwIfAborted();
      yield data.join('\n');
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function counted(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 100_000_000 ? value : undefined;
}

function updateUsage(provider: ProviderId, previous: GenerationUsage | undefined, usage?: ApiUsage): GenerationUsage | undefined {
  if (!usage || typeof usage !== 'object') return previous;
  let inputTokens = counted(usage.input_tokens ?? usage.prompt_tokens);
  if (provider === 'anthropic' && inputTokens !== undefined) {
    inputTokens += (counted(usage.cache_creation_input_tokens) ?? 0) + (counted(usage.cache_read_input_tokens) ?? 0);
  }
  inputTokens ??= previous?.inputTokens;
  const outputTokens = counted(usage.output_tokens ?? usage.completion_tokens) ?? previous?.outputTokens;
  const totalTokens = counted(usage.total_tokens) ?? (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return previous;
  return { inputTokens, outputTokens, totalTokens };
}

function collectText(onText?: (delta: string) => void) {
  let content = '';
  return {
    append(delta: unknown) {
      if (typeof delta !== 'string' || !delta) return;
      content += delta;
      if (content.length > maxResponseCharacters) throw new ProviderError('The model response exceeded the allowed size.');
      onText?.(delta);
    },
    complete(providerName: string, final = content) {
      if (final.length > maxResponseCharacters) throw new ProviderError('The model response exceeded the allowed size.');
      if (!final.trim()) throw new ProviderError(`${providerName} returned no tutor text. Choose a different model or reasoning effort.`);
      if (!content) onText?.(final);
      return final;
    },
  };
}

const stopMessages = {
  provider_token_limit: 'reached its output limit. Ask for a shorter reply or choose a model with more output space.',
  provider_refused: 'declined to answer this request.',
  provider_filtered: 'stopped the reply due to a content restriction.',
  provider_cancelled: 'cancelled the reply.',
  provider_incomplete: 'stopped before finishing the reply. Try the request again.',
  provider_error: 'could not finish the response.',
} as const;

function providerStop(name: string, category: keyof typeof stopMessages): ProviderError {
  return new ProviderError(`${name} ${stopMessages[category]}`, 502, category);
}

type ResponseData = { text: string; usage?: GenerationUsage };

function textBlocks(blocks: unknown, type: string): string {
  return Array.isArray(blocks) ? blocks.map(block => block?.type === type && typeof block.text === 'string' ? block.text : '').join('') : '';
}

const maxReasoningSummaryCharacters = 3500;

function collectReasoningSummary(onSummary: (text: string) => void) {
  const parts = new Map<string, { outputIndex: number; summaryIndex: number; text: string }>();
  let previous = '';
  function publish(text: string) {
    const snapshot = text.slice(0, maxReasoningSummaryCharacters);
    if (!snapshot.trim() || snapshot === previous) return;
    previous = snapshot;
    onSummary(snapshot);
  }
  return {
    update(event: ApiEvent) {
      const isDelta = event.type === 'response.reasoning_summary_text.delta';
      const chunk = isDelta ? event.delta : event.type === 'response.reasoning_summary_text.done' ? event.text : undefined;
      if (typeof chunk !== 'string' || !chunk) return;
      const outputIndex = counted(event.output_index) ?? 0;
      const summaryIndex = counted(event.summary_index) ?? 0;
      const key = outputIndex + ':' + summaryIndex;
      const part = parts.get(key);
      if (!part && parts.size >= 32) return;
      const prefix = isDelta ? part?.text ?? '' : '';
      parts.set(key, { outputIndex, summaryIndex, text: (prefix + chunk).slice(0, maxReasoningSummaryCharacters) });
      const snapshot = [...parts.values()].sort((a, b) => a.outputIndex - b.outputIndex || a.summaryIndex - b.summaryIndex)
        .map(part => part.text).join('\n\n');
      publish(snapshot);
    },
    complete(output: NonNullable<ApiEvent['response']>['output']) {
      if (!Array.isArray(output)) return;
      publish(output.flatMap(item => item?.type === 'reasoning' && Array.isArray(item.summary) ? item.summary : [])
        .flatMap(part => part?.type === 'summary_text' && typeof part.text === 'string' ? [part.text] : []).join('\n\n'));
    },
  };
}

function chatgptIncomplete(response: ApiEvent['response']): never {
  const reason = response?.incomplete_details?.reason;
  if (reason === 'max_output_tokens') throw providerStop('ChatGPT', 'provider_token_limit');
  if (reason === 'content_filter') throw providerStop('ChatGPT', 'provider_filtered');
  throw providerStop('ChatGPT', 'provider_incomplete');
}

async function readChatGPTStream(response: Response, signal: AbortSignal, onText?: (delta: string) => void, onSummary?: (text: string) => void): Promise<ResponseData> {
  const mediaType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  // The direct ChatGPT route can omit Content-Type. The event reader still requires response.completed.
  if (mediaType && mediaType !== 'text/event-stream') {
    void response.body?.cancel().catch(() => undefined);
    throw new ProviderError('ChatGPT returned an unexpected response format. Try the request again.');
  }

  const collector = collectText(onText);
  const summaries = onSummary && collectReasoningSummary(onSummary);
  for await (const data of responseEvents(response, signal)) {
    if (data === doneEvent) break;
    const event = parseEvent(data);
    if (typeof event.type !== 'string' && !event.error) {
      throw new ProviderError('ChatGPT returned an invalid response event. Try the request again.');
    }
    const status = event.response?.status;
    if (event.type === 'response.failed' || event.type === 'error' || event.error || status === 'failed') {
      const code = event.response?.error?.code ?? event.code;
      const error = planFailure(0, typeof code === 'string' ? code : undefined);
      throw new ProviderError(error.message, error.status, error.status === 429 ? 'usage_limit_exceeded' : 'provider_error');
    }
    if (event.type === 'response.incomplete' || status === 'incomplete') chatgptIncomplete(event.response);
    if (event.type === 'response.cancelled' || status === 'cancelled') throw providerStop('ChatGPT', 'provider_cancelled');
    if (event.type === 'response.refusal.delta' || event.type === 'response.refusal.done' || event.part?.type === 'refusal') {
      throw providerStop('ChatGPT', 'provider_refused');
    }
    if (event.type === 'response.completed') {
      if (status && status !== 'completed') throw providerStop('ChatGPT', 'provider_incomplete');
      const output = event.response?.output;
      const messages = Array.isArray(output) ? output.filter(item => item?.type === 'message' && item.role === 'assistant') : undefined;
      if (messages?.some(item => Array.isArray(item.content) && item.content.some(part => part?.type === 'refusal'))) {
        throw providerStop('ChatGPT', 'provider_refused');
      }
      const final = messages?.map(item => textBlocks(item.content, 'output_text')).join('');
      summaries?.complete(output);
      return { text: collector.complete('ChatGPT', final), usage: updateUsage('chatgpt', undefined, event.response?.usage) };
    }
    if (event.type === 'response.output_text.delta') collector.append(event.delta);
    else summaries?.update(event);
  }
  throw new ResponseStreamInterrupted('The response stream ended before completion.');
}

function checkStopReason(provider: ResolvedProvider, reason: unknown): boolean {
  if (reason == null) return false;
  if (provider.id === 'anthropic') {
    if (reason === 'end_turn' || reason === 'stop_sequence') return true;
    if (reason === 'max_tokens') throw providerStop(provider.name, 'provider_token_limit');
    if (reason === 'refusal') throw providerStop(provider.name, 'provider_refused');
    if (reason === 'pause_turn') throw providerStop(provider.name, 'provider_incomplete');
    if (reason === 'model_context_window_exceeded') {
      throw new ProviderError('Claude reached the model context limit. Shorten or split the request.', 422, 'provider_incomplete');
    }
  } else {
    if (reason === 'stop') return true;
    if (reason === 'length') throw providerStop(provider.name, 'provider_token_limit');
    if (reason === 'content_filter') throw providerStop(provider.name, 'provider_filtered');
    if (reason === 'aborted' && provider.id === 'deepseek') throw providerStop(provider.name, 'provider_cancelled');
  }
  // Tools and other server actions cannot complete a text-only tutor request.
  throw providerStop(provider.name, 'provider_error');
}

function completionChoice(event: ApiEvent, streamed: boolean, provider: ResolvedProvider) {
  const choice = Array.isArray(event.choices) ? event.choices[0] : undefined;
  const message = streamed ? choice?.delta : choice?.message;
  if (typeof message?.refusal === 'string' && message.refusal) throw providerStop(provider.name, 'provider_refused');
  return { content: message?.content, stop: checkStopReason(provider, choice?.finish_reason) };
}

function checkProviderEvent(provider: ResolvedProvider, event: ApiEvent) {
  if (event.error || event.type === 'error') throw providerStop(provider.name, 'provider_error');
}

async function readStandardStream(response: Response, provider: ResolvedProvider, signal: AbortSignal, onText?: (delta: string) => void): Promise<ResponseData> {
  const collector = collectText(onText);
  const anthropic = provider.id === 'anthropic';
  // These endpoints document or emit a [DONE] marker after their finish reason.
  // The other compatible endpoints still need an explicit successful finish reason.
  const requireDone = ['openai', 'deepseek', 'openrouter', 'ollama'].includes(provider.id);
  let stop = false;
  let usage: GenerationUsage | undefined;
  for await (const data of responseEvents(response, signal, !anthropic && !requireDone)) {
    if (data === doneEvent) {
      if (!anthropic && stop) return { text: collector.complete(provider.name), usage };
      break;
    }
    const event = parseEvent(data);
    checkProviderEvent(provider, event);
    usage = updateUsage(provider.id, usage, event.usage ?? (anthropic ? event.message?.usage : undefined));

    if (anthropic) {
      if (event.type === 'message_stop') {
        if (stop) return { text: collector.complete(provider.name), usage };
        break;
      }
      if (event.type === 'message_delta' && typeof event.delta === 'object' && event.delta) {
        stop = checkStopReason(provider, event.delta.stop_reason) || stop;
      }
      if (event.type === 'content_block_delta' && typeof event.delta === 'object' && event.delta?.type === 'text_delta') {
        if (stop) throw providerStop(provider.name, 'provider_error');
        collector.append(event.delta.text);
      }
    } else {
      const choice = completionChoice(event, true, provider);
      if (stop && typeof choice.content === 'string' && choice.content) throw providerStop(provider.name, 'provider_error');
      // OpenRouter repeats its terminal finish reason on its usage frame.
      collector.append(choice.content);
      stop ||= choice.stop;
    }
  }
  if (!anthropic && !requireDone && stop) return { text: collector.complete(provider.name), usage };
  throw new ResponseStreamInterrupted('The response stream ended before completion.');
}

async function readResponseBody(response: Response, signal: AbortSignal, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let result = '';
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read().catch(cause => { throw new ResponseStreamInterrupted('The response connection closed.', { cause }); });
      signal.throwIfAborted();
      result += decoder.decode(chunk.value, { stream: !chunk.done });
      if (result.length > limit) throw new ProviderError('The model response exceeded the allowed size.');
      if (chunk.done) return result;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function readStandardResponse(response: Response, provider: ResolvedProvider, signal: AbortSignal, onText?: (delta: string) => void): Promise<ResponseData> {
  const streaming = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() === 'text/event-stream';
  if (streaming) return readStandardStream(response, provider, signal, onText);
  const event = parseEvent(await readResponseBody(response, signal, maxResponseCharacters));
  checkProviderEvent(provider, event);
  const result = provider.id === 'anthropic'
    ? { stop: checkStopReason(provider, event.stop_reason), content: textBlocks(event.content, 'text') }
    : completionChoice(event, false, provider);
  if (!result.stop) throw providerStop(provider.name, 'provider_incomplete');
  const text = collectText(onText).complete(provider.name, typeof result.content === 'string' ? result.content : '');
  return { text, usage: updateUsage(provider.id, undefined, event.usage) };
}

function withTimeout(duration: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(duration);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

type PlanErrorDetails = { code?: unknown; param?: unknown; message?: unknown };

function rejectsReasoningSummary(error?: PlanErrorDetails): boolean {
  return error?.param === 'reasoning.summary' || error?.param === 'reasoning[summary]'
    || (typeof error?.message === 'string'
      && /\breasoning[.\s_]summar(?:y|ies)\b/iu.test(error.message)
      && /\b(?:unsupported|not support(?:ed)?|unknown parameter|unrecognized|not allowed)\b/iu.test(error.message));
}

function planRequestError(error: HttpError): ProviderError {
  return new ProviderError(error.message, error.status, error.status === 429 ? 'usage_limit_exceeded' : 'provider_error');
}

async function fetchProvider(
  provider: ResolvedProvider,
  path: string,
  options: RequestInit & { signal: AbortSignal },
  summaryBody?: string,
): Promise<{ response: Response; summary: 'requested' | 'fallback' | 'omitted' }> {
  try {
    const headers = providerHeaders(provider);
    const send = (body = options.body) => fetch(`${provider.url}${path}`, { ...options, body, redirect: 'error', headers });
    if (provider.id !== 'chatgpt') {
      const response = await send();
      checkedResponse(response, provider);
      return { response, summary: 'omitted' };
    }

    const { accessToken, row } = await siwcAccess(provider.accountId!, provider.model, options.signal, provider.chatgptConnectionId, provider.reasoningEffort);
    headers.authorization = 'Bearer ' + accessToken;
    headers.accept = 'text/event-stream';
    const metadata = summaryBody && Array.isArray(row.models)
      ? planModelSchema.safeParse(row.models.find(model => model?.id === provider.model)) : undefined;
    const canRequestSummary = metadata?.success && planReasoningEfforts(metadata.data).some(effort => effort !== 'none');
    const response = await send(canRequestSummary ? summaryBody : undefined);
    if (response.ok) return { response, summary: canRequestSummary ? 'requested' : 'omitted' };
    if (!canRequestSummary || (response.status !== 400 && response.status !== 422)) {
      throw planRequestError(await planHttpFailure(response));
    }

    const details = await readResponseBody(response, options.signal, 16_384)
      .then(raw => (JSON.parse(raw) as { error?: PlanErrorDetails } | null)?.error).catch(() => undefined);
    if (!rejectsReasoningSummary(details)) {
      throw planRequestError(planFailure(response.status, typeof details?.code === 'string' ? details.code : undefined));
    }
    options.signal.throwIfAborted();
    const fallback = await send();
    if (!fallback.ok) throw planRequestError(await planHttpFailure(fallback));
    return { response: fallback, summary: 'fallback' };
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
  options: GenerationOptions = {},
): Promise<GenerationResult> {
  const maxOutputTokens = options.maxOutputTokens ?? defaultOutputTokens(provider.id, provider.capabilities.contextWindowTokens);
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 16 || maxOutputTokens > 100_000) {
    throw new ProviderError('Choose an output limit between 16 and 100,000 tokens.', 400);
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 240_000) {
    throw new ProviderError('Choose a timeout between 1 and 240,000 milliseconds.', 400);
  }
  const schema = options.responseSchema && serializeProviderSchema(provider, options.responseSchema);
  const { path, body } = providerRequest(provider, system, messages, maxOutputTokens, schema);
  // One conservative token per serialized UTF-8 byte, including schema and
  // messages, plus output and framing. Use actual upstream usage when provided.
  const serializedBody = JSON.stringify(body);
  let summaryBody = provider.id === 'chatgpt' && options.onReasoningSummary && provider.reasoningEffort !== 'none'
    ? JSON.stringify({ ...body, reasoning: { effort: provider.reasoningEffort, summary: 'auto' } }) : undefined;
  const estimatedTokens = Buffer.byteLength(summaryBody ?? serializedBody) + maxOutputTokens + 256;
  const requestSignal = withTimeout(timeoutMs, signal);
  const request = { method: 'POST', body: serializedBody, signal: requestSignal };
  let outputStarted = false;
  const forward = (delta: string) => {
    outputStarted = true;
    onText?.(delta);
  };
  const forwardSummary = options.onReasoningSummary && ((text: string) => {
    outputStarted = true;
    options.onReasoningSummary?.(text);
  });
  let fallbackCount = 0;
  for (let attempt = 0; ; attempt++) {
    let release: Awaited<ReturnType<typeof reserveInference>> | undefined;
    let result: ResponseData | undefined;
    try {
      requestSignal.throwIfAborted();
      release = await reserveInference(provider, estimatedTokens, requestSignal);
      requestSignal.throwIfAborted();
      const { response, summary } = await fetchProvider(provider, path, request, summaryBody);
      if (summary === 'fallback') {
        summaryBody = undefined;
        fallbackCount += 1;
      }
      result = await (provider.id === 'chatgpt'
        ? readChatGPTStream(response, requestSignal, forward, summary === 'requested' ? forwardSummary : undefined)
        : readStandardResponse(response, provider, requestSignal, forward));
      requestSignal.throwIfAborted();
      return {
        text: unpackSchemaOptionals(provider.id, schema ? options.responseSchema : undefined, result.text),
        completion: 'completed',
        usage: result.usage,
        retryCount: attempt + fallbackCount,
      };
    } catch (error) {
      if (requestSignal.aborted) {
        if (signal?.aborted) throw new ProviderError('Tutor generation was cancelled.', 499, 'provider_cancelled', attempt);
        throw new ProviderError(`${provider.name} took too long to reply. Try a shorter request.`, 504, 'provider_timeout', attempt);
      }
      if (error instanceof ResponseStreamInterrupted) {
        // Preserve the Plan adapter's existing one-shot recovery before any text
        // was delivered. Other endpoints surface a failure for an explicit retry.
        if (provider.id !== 'chatgpt' || outputStarted || attempt > 0) {
          throw new ProviderError(`The ${provider.name} connection closed before the reply finished. Try sending the request again.`, 502, 'provider_incomplete', attempt);
        }
      } else {
        if (attempt && error instanceof ProviderError) throw new ProviderError(error.message, error.status, error.category, attempt);
        throw error;
      }
    } finally {
      await release?.(result?.usage);
    }
    try {
      await delay(350, undefined, { signal: requestSignal });
    } catch {
      if (signal?.aborted) throw new ProviderError('Tutor generation was cancelled.', 499, 'provider_cancelled', attempt);
      throw new ProviderError(`${provider.name} took too long to reply. Try a shorter request.`, 504, 'provider_timeout', attempt);
    }
  }
}

export async function getProviderModels(
  id: ProviderId, apiKey?: string, signal?: AbortSignal, accountId?: string, credentialSource?: ProviderSelection['credentialSource'],
): Promise<string[]> {
  if (id === 'chatgpt') {
    if (!accountId || apiKey) throw new ProviderError('Connect a ChatGPT plan in Settings to load these models.', 400);
    return (await refreshSiwcModels(accountId)).map(model => model.id);
  }
  const config = configs[id];
  const provider = resolveProvider({ id, model: config?.models[0] || 'model-discovery', apiKey, credentialSource }, accountId);
  await assertInferenceAllowed(provider);
  const requestSignal = withTimeout(10_000, signal);
  const { response } = await fetchProvider(provider, '/models', { method: 'GET', signal: requestSignal });
  const event = parseEvent(await readResponseBody(response, requestSignal, 3_000_000));
  if (!Array.isArray(event?.data)) throw new ProviderError('The model service returned an invalid model list.');
  const names = event.data.flatMap((entry) => typeof entry?.id === 'string' && modelPattern.test(entry.id) && !isCloudOllamaModel(id, entry.id) ? [entry.id] : []);
  return [...new Set(names)].sort().slice(0, 500);
}
