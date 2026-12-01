import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { providerIdSchema, type ProviderSelection } from '../shared/protocol';
import { resolveProvider } from '../server/providers';
import { runTutor, tutorPromptVersion } from '../server/tutor';
import { fixtureVersion, qualityCases } from './tutor-quality-fixtures';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    provider: { type: 'string', default: 'ollama' }, model: { type: 'string' },
    'prompt-version': { type: 'string', default: tutorPromptVersion },
    fixtures: { type: 'string', default: fixtureVersion }, case: { type: 'string', multiple: true },
    format: { type: 'string', default: 'json' }, output: { type: 'string' },
    'timeout-ms': { type: 'string', default: '90000' },
    'max-output-tokens': { type: 'string' }, 'context-window-tokens': { type: 'string' },
    concurrency: { type: 'string', default: '1' }, 'api-key-env': { type: 'string' },
    'account-id': { type: 'string' }, 'connection-id': { type: 'string' },
    'allow-paid': { type: 'boolean' }, live: { type: 'boolean' }, list: { type: 'boolean' }, help: { type: 'boolean' },
  },
});

function numberOption(name: 'timeout-ms' | 'max-output-tokens' | 'context-window-tokens' | 'concurrency', min: number, max: number) {
  const raw = values[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`--${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

if (values.help) {
  console.log(`Study AI tutor quality checks
  --list | --help
  --provider ID --model MODEL --prompt-version VERSION --fixtures VERSION
  --case FILTER (repeatable) --format json|ndjson --output PATH
  --timeout-ms MS --max-output-tokens N --context-window-tokens N --concurrency N
  --live [--allow-paid] [--api-key-env NAME] [--account-id UUID --connection-id UUID]
Defaults to a dry run. External or potentially paid inference requires --live and --allow-paid.`);
} else {
  await main();
}

async function main() {
  if (values['prompt-version'] !== tutorPromptVersion) throw new Error(`Available prompt version: ${tutorPromptVersion}.`);
  if (values.fixtures !== fixtureVersion) throw new Error(`Available fixture version: ${fixtureVersion}.`);
  if (values.format !== 'json' && values.format !== 'ndjson') throw new Error('Choose --format json or ndjson.');
  const id = providerIdSchema.parse(values.provider);
  const model = values.model ?? (id === 'ollama' ? process.env.OLLAMA_MODEL?.trim() || 'qwen3:1.7b' : undefined);
  const timeoutMs = numberOption('timeout-ms', 1, 240_000)!;
  const maxOutputTokens = numberOption('max-output-tokens', 16, 100_000);
  const contextWindowTokens = numberOption('context-window-tokens', 1024, 2_000_000);
  const concurrency = numberOption('concurrency', 1, 8)!;
  const filters = [...(values.case ?? []), ...positionals].map(item => item.toLowerCase());
  const selected = qualityCases.filter(({ id }) => !filters.length || filters.some(filter => id.includes(filter)));
  if (!selected.length) throw new Error('No fixture cases match the requested filters.');
  if (values.list) {
    console.log(JSON.stringify({ fixtureVersion, promptVersion: tutorPromptVersion, cases: selected.map(item => ({ id: item.id, intent: item.intent, rubric: item.rubric })) }, null, 2));
    return;
  }

  let provider: ProviderSelection | undefined;
  if (values.live) {
    if (!model) throw new Error('Provide --model for a live evaluation.');
    // Reject cloud providers before resolving keys or account connections.
    if (id !== 'ollama' && id !== 'lmstudio' && !values['allow-paid']) {
      throw new Error('This provider can use external or paid inference. Add --allow-paid to opt in.');
    }
    if (id === 'ollama') process.env.OLLAMA_BASE_URL ||= 'http://127.0.0.1:11434';
    const keyName = values['api-key-env'];
    const apiKey = keyName ? process.env[keyName]?.trim() : undefined;
    if (keyName && !apiKey) throw new Error('The chosen API key environment variable is empty.');
    provider = { id, model, apiKey, credentialSource: apiKey ? 'user' : values['allow-paid'] && id !== 'chatgpt' ? 'instance' : undefined };
    const resolved = resolveProvider(provider, values['account-id'], values['connection-id']);
    if ((resolved.funding !== 'local' || resolved.key) && !values['allow-paid']) {
      throw new Error('This endpoint can use external or paid inference. Add --allow-paid to opt in.');
    }
  }

  const settings = { provider: id, model: model ?? null, promptVersion: tutorPromptVersion, fixtureVersion,
    live: Boolean(provider), timeoutMs, maxOutputTokens: maxOutputTokens ?? 'application default',
    contextWindowTokens: contextWindowTokens ?? 'application default', concurrency };
  const statuses = { passed: 0, failed: 0, skipped: 0, errored: 0 };
  async function evaluate(item: typeof qualityCases[number]) {
    const meta = { id: item.id, humanReview: { status: 'pending', rubric: item.rubric } };
    if (!selected.includes(item) || !provider) {
      statuses.skipped++;
      return { ...meta, status: 'skipped', reason: !selected.includes(item) ? 'case filter' : 'live execution disabled' };
    }
    const started = performance.now();
    try {
      let preview = '';
      let outcome: Parameters<NonNullable<NonNullable<Parameters<typeof runTutor>[3]>['onDiagnostic']>>[0] | undefined;
      const reply = await runTutor({
        mode: item.mode, provider, providerAccountId: values['account-id'], chatgptConnectionId: values['connection-id'],
        messages: [...(item.history ?? []), { role: 'user', content: item.prompt }], ...item.context,
      }, part => { preview += part; }, AbortSignal.timeout(timeoutMs), {
        timeoutMs, maxOutputTokens, contextWindowTokens, correlationId: randomUUID(), onDiagnostic: fields => { outcome = fields; },
      });
      const checks = Object.fromEntries([
        ['Selected server intent matches fixture', reply.intent === item.intent],
        ['Assessment only comes from a grading operation', item.intent === 'grade' ? !!reply.assessment && reply.components.length === 0 : !reply.assessment],
        ...(item.checks?.(reply, preview) ?? []),
      ]);
      const status = Object.values(checks).every(Boolean) ? 'passed' : 'failed';
      statuses[status]++;
      const usage = outcome && Object.fromEntries(Object.entries({
        inputTokens: outcome.inputTokens, outputTokens: outcome.outputTokens, totalTokens: outcome.totalTokens,
      }).filter(([, value]) => value !== undefined));
      return { ...meta, status, latencyMs: Math.round(performance.now() - started),
        ...(usage && Object.keys(usage).length ? { usage } : {}), checks, reply };
    } catch (error) {
      statuses.errored++;
      const code = error && typeof error === 'object' && 'category' in error ? error.category
        : error && typeof error === 'object' && 'code' in error ? error.code : 'evaluation_error';
      return { ...meta, status: 'errored', latencyMs: Math.round(performance.now() - started), code };
    }
  }

  const cases = [];
  for (let start = 0; start < qualityCases.length; start += concurrency) {
    cases.push(...await Promise.all(qualityCases.slice(start, start + concurrency).map(evaluate)));
  }
  const report = values.format === 'ndjson'
    ? [{ type: 'settings', ...settings }, ...cases.map(item => ({ type: 'case', ...item })), { type: 'summary', ...statuses }]
      .map(item => JSON.stringify(item)).join('\n')
    : JSON.stringify({ settings, cases, summary: statuses }, null, 2);
  if (values.output) await writeFile(values.output, report + '\n', 'utf8');
  else console.log(report);
  if (statuses.failed || statuses.errored) process.exitCode = 1;
}
