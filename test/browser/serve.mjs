import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants } from 'node:fs';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl) throw new Error('Set TEST_DATABASE_URL to run browser tests with an isolated PostgreSQL schema.');
const apiPort = Number(process.env.STUDY_BROWSER_API_PORT ?? 33300);
const webPort = Number(process.env.STUDY_BROWSER_WEB_PORT ?? 35173);
const origin = 'http://127.0.0.1:' + webPort;
const schema = 'study_browser_' + randomUUID().replaceAll('-', '');
const admin = new pg.Client({ connectionString: databaseUrl });
const database = new URL(databaseUrl);
database.searchParams.set('options', '-c search_path=' + schema);
const stage = await mkdtemp(join(tmpdir(), 'study-ai-browser-'));
const children = new Set();
let createdSchema = false;
let connected = false;
const stopping = new Promise(resolve => {
  process.once('SIGINT', resolve);
  process.once('SIGTERM', resolve);
});

function start(args, env) {
  const child = spawn(process.execPath, args, { cwd: stage, env, stdio: 'inherit', detached: process.platform !== 'win32', windowsHide: true });
  children.add(child);
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      children.delete(child);
      resolve({ code, signal });
    });
  });
  return exited;
}

function signalChild(child, signal) {
  try {
    if (process.platform === 'win32') child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

async function readyApi() {
  const url = 'http://127.0.0.1:' + apiPort + '/api/health';
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_000) }).catch(() => null);
    if (response?.ok) return true;
    await delay(100);
  }
  throw new Error('The isolated API did not report healthy.');
}

const cards = [
  { front: 'What is a Python list?', back: 'An ordered, mutable collection.' },
  { front: 'Which index selects the first element?', back: 'Index 0.' },
  { front: 'Which method adds one element to the end?', back: 'append().' },
  { front: 'What does len(items) return?', back: 'The number of elements.' },
];
const questions = [
  { question: 'Which index selects the first element of a Python list?', options: ['0', '1', '2'], explanation: 'Python uses zero-based indexing.' },
  { question: 'Which Python list method adds one element to the end?', options: ['append()', 'sort()', 'pop()'], explanation: 'append adds one element at the end.' },
  { question: 'Which Python expression gives the size of a list?', options: ['len(items)', 'items[0]', 'items.pop()'], explanation: 'len returns the number of elements.' },
];
const failedRequests = new Set();
const upstream = createServer(async (request, response) => {
  try {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    let body = '';
    for await (const chunk of request) body += chunk;
    const { messages } = JSON.parse(body);
    const { learnerRequest, operation, quizTopic, recentQuizQuestions, teachingAction, quizSubmission } = JSON.parse(messages.at(-1).content);
    const previous = messages.map(message => message.content).join(' ');
    if (learnerRequest.startsWith('Retry browser fixture') && !failedRequests.has(learnerRequest)) {
      failedRequests.add(learnerRequest);
      response.writeHead(503).end();
      return;
    }

    let reply = { text: 'The fixture tutor answered your question.', activity: 'learning', components: [] };
    if (learnerRequest === 'Help me study project-notes.txt.') {
      const quote = 'A Python list is an ordered collection.';
      reply = { ...reply, text: quote + ' [M1]', materialEvidence: [{ id: 'M1', quote }] };
    } else if (learnerRequest === 'Create a roadmap for artifact state checks.') {
      reply = { text: 'Here is your roadmap.', activity: 'planning', components: [{
        type: 'roadmap', title: 'State checks roadmap', steps: [
          { title: 'Read the source', description: 'Read the fixture source.' },
          { title: 'Summarize the source', description: 'Summarize the fixture source.' },
        ],
      }] };
    } else if (learnerRequest === 'Explain Python list basics') {
      reply = { ...reply, text: 'Python lists are ordered and mutable. Would you like me to make four flashcards?' };
    } else if (operation === 'Make the flashcards previously offered for the current lesson.' || learnerRequest.startsWith('Create the flashcards')) {
      reply = { text: 'Here are your four flashcards.', activity: 'reviewing', components: [{ type: 'flashcards', title: 'Python list flashcards', cards }] };
    } else if (quizSubmission?.concept === 'Binary search') {
      reply = { text: 'That describes how each lookup reduces the possible positions.', activity: 'assessing', components: [], assessment: { outcome: 'correct' } };
    } else if (learnerRequest === 'Teach me binary search' || teachingAction?.concept === 'Binary search') {
      const transfer = teachingAction?.kind === 'transfer';
      reply = { text: 'Try this question about binary search.', activity: 'assessing', components: [{
        type: 'quiz', title: 'Binary search activity', concept: 'Binary search', options: [],
        question: transfer ? 'How would you use binary search to find an unused seat number?' : 'What happens to the search range at each step?',
        explanation: transfer ? 'Keep the half that can contain the first unused number, then repeat.' : 'The remaining search range is halved.',
        hints: ['Think about what the comparison tells you.'],
      }] };
    } else if (learnerRequest.startsWith('Create a beginner quiz') || typeof quizTopic === 'string') {
      const used = JSON.stringify(recentQuizQuestions ?? '') + previous;
      const question = questions.find(item => !used.includes(item.question));
      if (!question) throw new Error('The quiz fixture ran out of questions.');
      reply = { text: 'Try this Python question.', activity: 'assessing', components: [{
        type: 'quiz', title: 'Python list quiz', concept: 'Python lists', ...question,
        correctIndex: 0, hints: ['Recall the lesson on Python lists.'],
      }] };
    }

    const output = JSON.stringify(reply);
    response.setHeader('content-type', 'text/event-stream');
    for (const content of [output.slice(0, 40), output.slice(40)]) {
      response.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n');
    }
    response.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n');
    response.end('data: [DONE]\n\n');
  } catch (error) {
    console.error('Browser fixture failed:', error);
    response.writeHead(500).end();
  }
});

try {
  await admin.connect();
  connected = true;
  await admin.query('CREATE SCHEMA ' + schema);
  createdSchema = true;
  await Promise.all(['app', 'src', 'server', 'shared', 'public', 'package.json', 'package-lock.json', 'next.config.ts', 'tsconfig.json', 'node_modules']
    .map(name => cp(name, join(stage, name), { recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE })));

  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const env = {
    ...process.env,
    NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1',
    DATABASE_URL: database.toString(),
    APP_ORIGIN: origin,
    HOST: '127.0.0.1',
    PORT: String(apiPort),
    WEB_HOST: '127.0.0.1',
    WEB_PORT: String(webPort),
    STUDY_API_ORIGIN: 'http://127.0.0.1:' + apiPort,
    OLLAMA_BASE_URL: 'http://127.0.0.1:' + upstream.address().port,
    OLLAMA_MODEL: 'browser-fixture',
    OLLAMA_API_KEY: '',
    OPENAI_API_KEY: '',
    ANTHROPIC_API_KEY: '',
    GEMINI_API_KEY: '',
    DEEPSEEK_API_KEY: '',
    OPENROUTER_API_KEY: '',
    LMSTUDIO_BASE_URL: '',
    OPENAI_COMPATIBLE_BASE_URL: '',
    LOCAL_AI_BASE_URL: '',
    STUDY_SEARCH_PROVIDER: '',
    SEARXNG_URL: '',
    SIWC_ENABLED: '',
    SIWC_TOKEN_KEY: '',
    SECURE_COOKIES: 'false',
    STUDY_ALLOW_GUESTS: 'true',
    TRUST_PROXY_HOPS: '0',
    STUDY_TRUSTED_LOCAL_INFERENCE: 'true',
    STUDY_CONTEXT_WINDOW_TOKENS: '8192',
  };
  const build = await Promise.race([start(['node_modules/next/dist/bin/next', 'build'], env), stopping]);
  if (build) {
    if (build.code !== 0) throw new Error('The browser fixture could not build Study AI.');
    const api = start(['--import', 'tsx', 'server/index.ts'], env);
    const ready = await Promise.race([readyApi(), api, stopping]);
    if (ready === true) {
      const web = start(['node_modules/next/dist/bin/next', 'start', '--hostname', '127.0.0.1', '--port', String(webPort)], env);
      await Promise.race([api, web, stopping]);
    } else if (ready) throw new Error('The browser fixture API exited before becoming healthy.');
  }
} finally {
  const running = [...children];
  const exited = running.map(child => once(child, 'exit'));
  for (const child of running) signalChild(child, 'SIGTERM');
  await Promise.race([Promise.all(exited), delay(2_000, undefined, { ref: false })]);
  for (const child of children) signalChild(child, 'SIGKILL');
  await Promise.all(exited);
  upstream.closeAllConnections();
  if (upstream.listening) await new Promise(resolve => upstream.close(resolve));
  try {
    if (createdSchema) await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
  } finally {
    if (connected) await admin.end();
    await rm(stage, { recursive: true, force: true });
  }
}
