import assert from 'node:assert/strict';
import { test } from 'node:test';
import { acceptsFlashcardOffer, flashcardOffer, requestsFlashcards } from '../shared/flashcards';
import { getProviderCatalog, getProviderModels, ProviderError, resolveProvider } from '../server/providers';
import { parseTutorReply, readTutorTextPrefix, runTutor, selectIntent, selectPriority, tutorPromptVersion, type TutorInput } from '../server/tutor';

const provider = { id: 'ollama', model: 'fixtures/tiny-test' } as const;

test('adaptive study prioritizes correction, alternate retesting, and due reviews', () => {
  const context: TutorInput = {
    mode: 'adaptive', provider,
    messages: [{ role: 'user', content: 'Continue learning forces.' }],
    knowledge: [{ concept: 'Newton’s third law', mastery: 30, misconception: 'The bigger object pushes harder' }],
  };
  assert.deepEqual(selectPriority(context), { activity: 'correcting', focus: 'Newton’s third law' });
  const retest = selectPriority({
    ...context,
    messages: [
      { role: 'assistant', content: 'Try thinking in pairs.', activity: 'correcting' },
      ...context.messages,
    ],
  });
  assert.deepEqual(retest, { activity: 'retesting', focus: 'Newton’s third law' });
  const review = selectPriority({
    ...context, knowledge: [{ concept: 'Friction', mastery: 80, dueAt: '2001-01-01' }],
  });
  assert.deepEqual(review, { activity: 'reviewing', focus: 'Friction' });
});

test('structured replies reject invalid components and cannot authorize grading', () => {
  const object = {
    text: 'Recall how gravity acts.', activity: 'assessing',
    assessment: { concept: 'Gravity', score: 65 },
    components: [{ type: 'quiz', title: 'Forces', question: 'Which acts down?', options: ['Gravity', 'Tension'], correctIndex: 0 }],
  };
  const reply = parseTutorReply(JSON.stringify(object));
  assert.deepEqual(reply.components.map(({ type }) => type), ['quiz']);
  assert.equal(reply.assessment, undefined);
  for (const invalid of [
    { type: 'html', title: 'Unsafe', content: '<script></script>' },
    { type: 'sources', title: 'Invented', sources: [{ title: 'Unverified', url: 'https://example.com' }] },
  ]) {
    assert.throws(() => parseTutorReply(JSON.stringify({ ...object, components: [...object.components, invalid] })), { code: 'response_schema_invalid' });
  }
  assert.throws(() => parseTutorReply(JSON.stringify(object), { gradeConcept: 'Gravity' }), { code: 'response_schema_invalid' });
});

test('generated roadmaps link prerequisites to earlier steps only', () => {
  const reply = parseTutorReply(JSON.stringify({
    text: 'Start with a short exercise.', activity: 'planning',
    components: [{ type: 'roadmap', title: 'Learn programming', steps: [
      { title: 'Write a loop', concept: 'Loops', description: 'Print the numbers from one to five.', prerequisites: ['Finish the project'], minutes: 20 },
      { title: 'Test a function', concept: 'Testing', description: 'Write two tests for a conversion function.', prerequisites: ['loops', 'Write a loop', 'Imaginary prerequisite'], minutes: 30 },
      { title: 'Finish the project', description: 'Use a loop and a tested function in a calculator.', prerequisites: ['testing', 'Finish the project'], minutes: 45 },
    ] }],
  }));
  const roadmap = reply.components[0];
  assert.ok(roadmap?.type === 'roadmap');
  assert.deepEqual(roadmap.steps.map(step => step.prerequisites), [[], ['Write a loop'], ['Test a function']]);
});

test('streams only the user-facing text, including split JSON escapes', () => {
  const raw = '{"text":"Try \\"net force\\".\uD83D\uDCAA\\nCheck your reasoning.","components":[{"correctIndex":1}]}';
  let previous = '';
  for (let end = 1; end <= raw.length; end++) {
    const prefix = readTutorTextPrefix(raw.slice(0, end));
    assert.ok(prefix.startsWith(previous));
    assert.ok(!prefix.includes('correctIndex'));
    previous = prefix;
  }
  assert.equal(previous, 'Try "net force".💪\nCheck your reasoning.');
  assert.equal(readTutorTextPrefix('```json\n{"text":"An escape: \\u271'), 'An escape: ');
  assert.equal(readTutorTextPrefix('```json\n{"text":"An escape: \\u2713'), 'An escape: ✓');
  assert.throws(() => parseTutorReply('A concise plain-text lesson.'), { code: 'response_schema_invalid' });
  assert.throws(() => parseTutorReply('{"text":"Draft preview'), { code: 'response_schema_invalid' });
  assert.throws(() => parseTutorReply('Here is your reply: {"components":[{"correctIndex":1}]'), { code: 'response_schema_invalid' });
});

test('restores model LaTeX commands that were parsed as JSON control escapes', () => {
  const reply = parseTutorReply(JSON.stringify({ text: 'Net force: $2\times3 = 6\text{ N}$.\n\tNext step.', activity: 'learning', components: [] }));
  assert.equal(reply.text, 'Net force: $2\\times3 = 6\\text{ N}$.\n\tNext step.');
});

test('the Ollama SSE fixture retains page grounding and search queries stay separate from private context', async (t) => {
  const originalOllama = process.env.OLLAMA_BASE_URL;
  const originalSearch = process.env.SEARXNG_URL;
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:46321';
  process.env.SEARXNG_URL = 'http://127.0.0.1:46322';
  t.after(() => {
    if (originalOllama === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = originalOllama;
    if (originalSearch === undefined) delete process.env.SEARXNG_URL;
    else process.env.SEARXNG_URL = originalSearch;
  });

  const requests: { url: URL; body: RequestInit['body'] }[] = [];
  const output = ['{"text":"Newton’s second law ', 'follows [M1] and [S1].","activity":"learning","components":[]}'];
  const fixture = t.mock.method(globalThis, 'fetch', async (request: string | URL | Request, options?: RequestInit) => {
    const url = new URL(String(request));
    requests.push({ url, body: options?.body });
    if (url.pathname === '/search') {
      return Response.json({ results: [
        { title: 'Newton’s Laws', url: 'https://science.nasa.gov/', content: 'A public search excerpt.' },
        { title: 'Unsafe URL', url: 'javascript:alert(1)' },
      ] });
    }
    if (url.pathname === '/v1/models') return Response.json({ data: [{ id: 'fixtures/tiny-test' }, { id: 'invalid model id' }, { id: 'model:cloud' }] });
    const encoder = new TextEncoder();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(': heartbeat\r\n\r\n'));
        for (const content of output) {
          const event = encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\r\n\r\n`);
          controller.enqueue(event.slice(0, 12));
          controller.enqueue(event.slice(12));
        }
        controller.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  });

  const chunks: string[] = [];
  const result = await runTutor({
    mode: 'adaptive', provider, search: true,
    messages: [
      { role: 'user', content: 'Previous private history' },
      { role: 'assistant', content: 'I see.' },
      { role: 'user', content: 'Explain Newton second law' },
    ],
    knowledge: [{ concept: 'Private knowledge record', mastery: 56 }],
    materials: [{ name: 'Lecture.pdf', content: `[Page 3]\n${'Linear motion. '.repeat(150)}\nNewton second law connects force and acceleration.` }],
  }, (delta) => chunks.push(delta), undefined, { contextWindowTokens: 16_384 });
  assert.equal(result.text, 'Newton’s second law follows [M1] and [S1](<https://science.nasa.gov/>).\n\nStudy excerpts provided: Lecture.pdf, page 3.');
  assert.equal(chunks.join(''), 'Newton’s second law follows [M1] and [S1].\n\nStudy excerpts provided: Lecture.pdf, page 3.');
  assert.ok(chunks.length > 1);
  assert.deepEqual(result.components, [{ type: 'sources', title: 'Web sources', sources: [{
    title: '[S1] Newton’s Laws', url: 'https://science.nasa.gov/', description: 'A public search excerpt.',
  }] }]);
  assert.equal(requests[0]?.url.searchParams.get('q'), 'Newton second law');
  assert.ok(!requests[0]?.url.href.includes('Private'));
  assert.equal(requests[1]?.url.pathname, '/v1/chat/completions');
  const body = JSON.parse((requests[1]?.body ?? '') as string) as { messages: { role: string; content: string }[] };
  const context = JSON.parse(body.messages.at(-1)?.content ?? '{}');
  assert.equal(context.studyExcerpts[0].page, 3);
  assert.match(context.studyExcerpts[0].excerpt, /force and acceleration/);
  assert.equal(context.learningRecords[0].concept, 'Private knowledge record');
  assert.deepEqual(await getProviderModels('ollama'), ['fixtures/tiny-test']);
  assert.equal(fixture.mock.callCount(), 3);
  assert.equal(getProviderCatalog().find(({ id }) => id === 'ollama')?.enabled, true);
  assert.equal(resolveProvider(provider).funding, 'local');
  assert.throws(() => resolveProvider({ ...provider, model: 'model:cloud' }), ProviderError);
  process.env.OLLAMA_BASE_URL = 'http://ollama:11434';
  assert.equal(resolveProvider(provider).funding, 'server-endpoint');
});

test('materials-only chat withholds an unsupported answer until its exact source quote is checked', async (t) => {
  const previous = process.env.OLLAMA_BASE_URL;
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:46321';
  t.after(() => {
    if (previous === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = previous;
  });
  const providerFixture = t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, options?: RequestInit) => {
    const body = JSON.parse(String(options?.body));
    const request = JSON.parse(body.messages.at(-1).content);
    assert.equal(request.studyExcerpts[0].page, undefined);
    assert.equal(body.response_format.json_schema.schema.required.includes('materialEvidence'), true);
    const asksForRoom = request.learnerRequest.includes('room');
    const text = asksForRoom ? 'The room was 2. [M1]' : 'The mnemonic pairs violet and amber. [M99]';
    const materialEvidence = [{ id: 'M1', quote: asksForRoom && !request.learnerRequest.includes('number') ? 'The room was 2.' : 'The mnemonic pairs violet and amber.' }];
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text, activity: 'learning', materialEvidence, components: [] }) } }] });
  });
  const input: Pick<TutorInput, 'mode' | 'sourceMode' | 'provider' | 'materials'> = {
    mode: 'personal', sourceMode: 'materials', provider,
    materials: [{ name: 'Demo notes.pdf', content: '[Page 2]\nThe mnemonic pairs violet and amber.' }],
  };
  const deltas: string[] = [];
  const absent = await runTutor({ ...input, messages: [{ role: 'user', content: 'Which room was used?' }] }, delta => deltas.push(delta));
  assert.match(absent.text, /do not state enough/u);
  assert.doesNotMatch(absent.text, /The room was 2/u);
  assert.deepEqual(deltas, [absent.text]);
  const irrelevantQuote = await runTutor({ ...input, messages: [{ role: 'user', content: 'What room number was used?' }] });
  assert.match(irrelevantQuote.text, /do not state enough/u);
  const supported = await runTutor({ ...input, messages: [{ role: 'user', content: 'Which colors are paired?' }] });
  assert.match(supported.text, /violet and amber\. \[M1\]/u);
  assert.match(supported.text, /Demo notes\.pdf, page 2/u);
  assert.doesNotMatch(supported.text, /M99/u);
  assert.equal(providerFixture.mock.callCount(), 3);
});

test('the Claude fixture uses Messages, streams only text blocks, and honors user-key selection', async (t) => {
  const fetchFixture = t.mock.method(globalThis, 'fetch', async (request: string | URL | Request, options?: RequestInit) => {
    assert.equal(request, 'https://api.anthropic.com/v1/messages');
    const headers = new Headers(options?.headers);
    assert.equal(headers.get('x-api-key'), 'fixture-only');
    assert.equal(headers.get('anthropic-version'), '2023-06-01');
    const body = JSON.parse(String(options?.body));
    assert.equal(body.output_config.effort, 'low');
    assert.equal(body.output_config.format.type, 'json_schema');
    assert.equal(body.messages[0].role, 'user');
    const events = [
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Fixture private text' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: '{"text":"This is local fixture data.","activity":"learning","components":[]}' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const result = await runTutor({
    mode: 'personal', messages: [{ role: 'user', content: 'Teach an example.' }],
    provider: { id: 'anthropic', model: 'claude-haiku-5-5', apiKey: 'fixture-only', reasoningEffort: 'low' },
  });
  assert.equal(result.text, 'This is local fixture data.');
  assert.equal(fetchFixture.mock.callCount(), 1);
});

test('explicit Ollama quiz requests carry a schema requiring a gradeable component', async (t) => {
  const original = process.env.OLLAMA_BASE_URL;
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:46321';
  t.after(() => {
    if (original === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = original;
  });
  const fixture = t.mock.method(globalThis, 'fetch', async (_request: string | URL | Request, options?: RequestInit) => {
    const body = JSON.parse(String(options?.body));
    assert.equal(body.response_format.type, 'json_schema');
    const components = body.response_format.json_schema.schema.properties.components;
    assert.equal(components.minItems, 1);
    assert.equal(components.items.properties.type.const, 'quiz');
    assert.ok(components.items.required.includes('correctIndex'));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      text: 'The correct answer is acceleration.', activity: 'assessing', components: [{
        type: 'quiz', title: 'Physics', question: 'Which quantity is the rate of change of velocity?',
        options: ['Acceleration', 'Distance'], correctIndex: 0, explanation: 'Acceleration is the change in velocity over time.',
        hint: 'The answer is acceleration.',
        hints: ['Choose acceleration.', 'Study the change over time.'],
      }],
    }) } }] });
  });
  const chunks: string[] = [];
  const result = await runTutor({
    mode: 'quiz', provider, messages: [{ role: 'user', content: 'Create a multiple-choice quiz on motion.' }],
  }, chunk => chunks.push(chunk));
  assert.equal(fixture.mock.callCount(), 1);
  assert.equal(result.text, 'Here’s a question to try.');
  assert.deepEqual(chunks, [result.text]);
  const quiz = result.components[0];
  assert.ok(quiz?.type === 'quiz');
  assert.equal(quiz.hint, undefined);
  assert.deepEqual(quiz.hints, ['Study the change over time.']);
});

test('written quizzes request empty options and grade the stored question without generating another artifact', async (t) => {
  const original = process.env.OLLAMA_BASE_URL;
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:46321';
  t.after(() => {
    if (original === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = original;
  });
  const question = 'How does a force change motion?';
  const fixture = t.mock.method(globalThis, 'fetch', async (_request: string | URL | Request, options?: RequestInit) => {
    const body = JSON.parse(String(options?.body));
    const schema = body.response_format.json_schema.schema;
    const userData = JSON.parse(body.messages.at(-1).content);
    if (!userData.quizSubmission) {
      assert.equal(schema.properties.components.items.properties.options.maxItems, 0);
      assert.equal(schema.properties.components.items.properties.correctIndex, undefined);
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        text: 'Try the question.', activity: 'assessing', components: [{ type: 'quiz', title: 'Motion', question, options: [], explanation: 'A net force causes acceleration.' }],
      }) } }] });
    }
    assert.equal(schema.properties.components.maxItems, 0);
    assert.ok(schema.required.includes('assessment'));
    assert.equal(body.messages.length, 2);
    assert.equal(userData.quizSubmission.question, question);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      text: 'Your answer is correct. A net force causes acceleration.', activity: 'assessing',
      ...(userData.quizSubmission.answer === 'Skip' ? {} : { assessment: { outcome: 'incorrect' } }),
      components: [],
    }) } }] });
  });
  const written = await runTutor({
    mode: 'quiz', provider, messages: [{ role: 'user', content: 'Create one open-ended quiz question. Use an empty options list, no multiple-choice answers.' }],
  });
  assert.deepEqual(written.components[0], { type: 'quiz', title: 'Motion', question, options: [], explanation: 'A net force causes acceleration.' });
  const input: TutorInput = {
    mode: 'quiz', provider, messages: [{ role: 'assistant', content: 'Earlier conversation.' }, { role: 'user', content: 'It never changes.' }],
    answerQuiz: { question, concept: 'Force', answer: 'It never changes.' },
  };
  const graded = await runTutor(input);
  assert.deepEqual(graded.assessment, { concept: 'Force', score: 0 });
  assert.equal(graded.activity, 'correcting');
  assert.equal(graded.text, 'A net force causes acceleration.');
  assert.deepEqual(graded.components, []);
  await assert.rejects(runTutor({
    ...input, answerQuiz: { question, concept: 'Force', answer: 'Skip' },
  }), /did not grade this answer/);
  assert.equal(fixture.mock.callCount(), 3);
});

test('a clear numerical mismatch fails even when the model might give an incorrect pass', async (t) => {
  const original = process.env.OLLAMA_BASE_URL;
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:46321';
  t.after(() => {
    if (original === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = original;
  });
  const fetchFixture = t.mock.method(globalThis, 'fetch', async (_request: string | URL | Request, options?: RequestInit) => {
    const { messages } = JSON.parse(String(options?.body));
    const { quizSubmission } = JSON.parse(messages.at(-1).content);
    const requiresPrecision = quizSubmission.question.includes('significant figures');
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      text: requiresPrecision ? 'Write the value with three significant figures.' : 'The conversion is equivalent.',
      activity: 'assessing', components: [], assessment: { outcome: requiresPrecision ? 'partial' : 'correct' },
    }) } }] });
  });
  const grading = { question: 'What is the net force?', concept: 'Force', questionType: 'numerical' as const, expectedAnswer: '6 N. Multiply mass and acceleration.' };
  const grade = (answer: string, allowRetry = false) => runTutor({
    mode: 'quiz', provider, messages: [{ role: 'user', content: answer }], answerQuiz: { ...grading, answer, allowRetry },
  });
  const wrong = await grade('12 N');
  assert.deepEqual(wrong.assessment, { concept: 'Force', score: 0 });
  assert.match(wrong.text, /expected value is 6 N/u);
  const retry = await grade('12 N', true);
  assert.doesNotMatch(retry.text, /6 N/u);
  assert.equal(fetchFixture.mock.callCount(), 0);
  const equivalent = await grade('6000 mN');
  assert.equal(equivalent.assessment?.score, 100);
  assert.equal(fetchFixture.mock.callCount(), 1);
  const precision = await runTutor({
    mode: 'quiz', provider, messages: [{ role: 'user', content: '6 N' }],
    answerQuiz: { ...grading, question: 'Give the net force to three significant figures.', expectedAnswer: '6.00 N', answer: '6 N' },
  });
  assert.equal(precision.assessment?.score, 50);
  assert.match(precision.text, /three significant figures/u);
  assert.equal(fetchFixture.mock.callCount(), 2);
});

test('requested calculations recover from one formula-only local reply and report an unfinished retry', async (t) => {
  const original = process.env.OLLAMA_BASE_URL;
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:46321';
  t.after(() => {
    if (original === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = original;
  });
  let recovered = true;
  const fetchFixture = t.mock.method(globalThis, 'fetch', async (_request: string | URL | Request, options?: RequestInit) => {
    const system: string = JSON.parse(String(options?.body)).messages[0].content;
    const isRetry = system.includes('Complete this calculation in this reply.');
    const text = isRetry && recovered ? 'Result: 6 N.\nUse 2 × 3 = 6.' : 'Use F = ma, the mass of 2 kg, and the acceleration of 3 m/s².';
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ text, activity: 'learning', components: [] }) } }] });
  });
  const input: TutorInput = {
    mode: 'personal', provider,
    messages: [{ role: 'user', content: 'A 2 kg cart accelerates at 3 m/s². Show the calculation and give the net force in newtons.' }],
  };
  const deltas: string[] = [];
  const reply = await runTutor(input, delta => deltas.push(delta));
  assert.match(reply.text, /Result: 6 N/u);
  assert.deepEqual(deltas, [reply.text]);
  assert.equal(fetchFixture.mock.callCount(), 2);
  recovered = false;
  await assert.rejects(runTutor(input), /did not finish the calculation/u);
  assert.equal(fetchFixture.mock.callCount(), 4);
});

test('identifies flashcard requests, commitments, and direct acceptances without treating explanations as requests', () => {
  assert.equal(requestsFlashcards('Show me flashcards on language models.'), true);
  assert.equal(requestsFlashcards('Can you turn this into a few flash cards?'), true);
  assert.equal(requestsFlashcards('How do I make flashcards?'), false);
  assert.equal(requestsFlashcards('Please do not make flashcards.'), false);
  assert.equal(flashcardOffer('To reinforce this concept, let’s create some simple flashcards.'), 'delivery');
  assert.equal(flashcardOffer('Would you like a deck of flashcards?'), 'offer');
  assert.equal(flashcardOffer('I can create some flashcards if you want.'), 'offer');
  assert.equal(flashcardOffer('Flashcards are useful for recall.'), null);
  assert.equal(acceptsFlashcardOffer('Okay, thanks!'), true);
  assert.equal(acceptsFlashcardOffer('Okay, give me a quiz instead.'), false);
});

test('Adaptive and Personal Study make real flashcards on explicit request or acceptance', async (t) => {
  const original = process.env.OLLAMA_BASE_URL;
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:46321';
  t.after(() => {
    if (original === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = original;
  });
  const fixture = t.mock.method(globalThis, 'fetch', async (_request: string | URL | Request, options?: RequestInit) => {
    const body = JSON.parse(String(options?.body));
    const { learnerRequest, operation } = JSON.parse(body.messages.at(-1).content);
    if (learnerRequest === 'Okay.' && !operation) {
      assert.equal(body.response_format.type, 'json_schema');
      return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"text":"You can review that deck whenever you like.","activity":"learning","components":[]}' } }] });
    }
    assert.equal(body.response_format.type, 'json_schema');
    const components = body.response_format.json_schema.schema.properties.components;
    assert.equal(components.minItems, 1);
    assert.equal(components.items.properties.type.const, 'flashcards');
    assert.match(operation ?? learnerRequest, /flashcards/i);
    const numbered = learnerRequest.includes('four flashcards');
    if (numbered) {
      const cards = components.items.properties.cards;
      assert.equal(cards.minItems, 4);
      assert.equal(cards.maxItems, 4);
    }
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      text: 'Try these flashcards.', activity: 'learning',
      assessment: { concept: 'Tokenization', score: 95 },
      components: [{
        type: 'flashcards', title: 'Tokenization', cards: numbered
          ? Array.from({ length: 4 }, (_, index) => ({ front: `Question ${index + 1}?`, back: `Answer ${index + 1}` }))
          : [{ front: 'What is a token?', back: 'A unit of text that a model processes.' }],
      }],
    }) } }] });
  });
  const chunks: string[] = [];
  const adaptive = await runTutor({
    mode: 'adaptive', provider, messages: [{ role: 'user', content: 'Show me flashcards on language models.' }],
  }, (chunk) => chunks.push(chunk));
  const exact = await runTutor({
    mode: 'adaptive', provider, messages: [{ role: 'user', content: 'Create four flashcards on tokenization.' }],
  });
  assert.equal(exact.components[0]?.type === 'flashcards' && exact.components[0].cards.length, 4);
  const personal = await runTutor({
    mode: 'personal', provider, messages: [
      { role: 'user', content: 'Teach me the basics of tokenization.' },
      { role: 'assistant', content: 'A token is a unit of text. Would you like me to make flashcards?', activity: 'learning' },
      { role: 'user', content: 'Okay.' },
    ],
  });
  const alreadyDelivered = await runTutor({
    mode: 'personal', provider, messages: [
      { role: 'user', content: 'Make flashcards about tokenization.' },
      { role: 'assistant', content: 'Here are the flashcards.', hasFlashcards: true, activity: 'reviewing' },
      { role: 'user', content: 'Okay.' },
    ],
  });
  assert.equal(fixture.mock.callCount(), 4);
  assert.deepEqual(alreadyDelivered.components, []);
  assert.deepEqual(chunks, [adaptive.text]);
  for (const reply of [adaptive, personal]) {
    assert.deepEqual(reply.components.map(({ type }) => type), ['flashcards']);
    assert.equal(reply.activity, 'reviewing');
    assert.equal(reply.assessment, undefined);
  }
});

test('missing flashcard output cannot become a phantom deck or silently switch to a quiz', async (t) => {
  const fixture = t.mock.method(globalThis, 'fetch', async () => {
    const events = [
      { type: 'content_block_delta', delta: { type: 'text_delta', text: '{"text":"Tokens are pieces of text. ' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Let’s create some simple flashcards.","activity":"learning","components":[{"type":"quiz","title":"Tokens","question":"What is a token?","options":[]}]}' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  });
  const cloud = { id: 'anthropic', model: 'claude-haiku-5-5', apiKey: 'fixture-only' } as const;
  const chunks: string[] = [];
  const result = await runTutor({
    mode: 'adaptive', provider: cloud, messages: [{ role: 'user', content: 'Teach me about tokens.' }],
  }, (chunk) => chunks.push(chunk));
  assert.equal(result.text, 'Tokens are pieces of text. Would you like flashcards on this topic?');
  assert.deepEqual(result.components, []);
  assert.doesNotMatch(chunks.join(''), /create some simple flashcards/iu);
  await assert.rejects(runTutor({
    mode: 'adaptive', provider: cloud, messages: [{ role: 'user', content: 'Create flashcards about tokens.' }],
  }), { code: 'response_schema_invalid' });
  assert.equal(fixture.mock.callCount(), 2);
});
