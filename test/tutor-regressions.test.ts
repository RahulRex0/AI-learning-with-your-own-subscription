import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { diagnosticRecord } from '../server/diagnostics';
import { completedQuizOutcome, quizMasteryScore } from '../server/quiz-policy';
import { parseTutorReply, runTutor, selectIntent, tutorPromptVersion, type TutorInput } from '../server/tutor';
import { learnerMessageLimit } from '../shared/protocol';
import { defaultQuizOptions } from '../shared/quiz';

const provider = { id: 'ollama', model: 'fixture-context' } as const;
const quizOptions = { ...defaultQuizOptions, questionType: 'multiple-choice' as const };
const fixtureReply = { text: 'The example answer.', activity: 'learning', components: [] };
const context = (content: string, extra?: Partial<TutorInput>): TutorInput => ({
  provider, mode: 'personal', messages: [{ role: 'user', content }], ...extra,
});

function localFixture(t: TestContext) {
  const previous = process.env.OLLAMA_BASE_URL;
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:49919';
  t.after(() => {
    if (previous === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = previous;
  });
}

function completed(reply: unknown = fixtureReply) {
  return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }] });
}

function quizReply(options: string[], correctIndex = 0) {
  return {
    text: 'Try one question.', activity: 'assessing',
    components: [{
      type: 'quiz', title: 'Fixture', question: 'Which option fits?', explanation: 'This is the expected option.',
      options, correctIndex,
    }],
  };
}

test('production quiz validation preserves signed numbers, symbols, case, and spaces in displayed choices', async (t) => {
  localFixture(t);
  let choices = ['-2', '2', '0'];
  const fixture = t.mock.method(globalThis, 'fetch', async () => completed(quizReply(choices, 1)));
  for (const options of [['-2', '2', '0'], ['C', 'C++', 'C#'], ['Foo', 'foo', 'FOO'], ['a  b', 'a b', ' a\tb ']]) {
    choices = options;
    const reply = await runTutor(context('Give me a practice question.', { mode: 'quiz', quizOptions }));
    const quiz = reply.components[0];
    assert.ok(quiz?.type === 'quiz');
    assert.deepEqual(quiz.options, options);
    assert.equal(quiz.correctIndex, 1);
    assert.equal(quiz.options[quiz.correctIndex], options[1]);
  }
  assert.equal(fixture.mock.callCount(), 4);
  for (const duplicate of [['2', '2', '0'], [' 2 ', '2', '0'], ['café', 'cafe\u0301', 'tea']]) {
    assert.throws(() => parseTutorReply(JSON.stringify(quizReply(duplicate))), { code: 'response_schema_invalid' });
  }
  assert.throws(() => parseTutorReply(JSON.stringify(quizReply(['C', 'C++'], 2))), { code: 'response_schema_invalid' });
  assert.doesNotThrow(() => parseTutorReply(JSON.stringify(quizReply(['é', 'e', 'É']))));
});

test('accepted Unicode and boundary-length current messages reach the provider in full', async (t) => {
  localFixture(t);
  let envelope: { learnerRequest: string; studyExcerpts: unknown[]; quizSubmission?: unknown } | undefined;
  let messageCount = 0;
  const fixture = t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, request?: RequestInit) => {
    const { messages } = JSON.parse(String(request?.body));
    envelope = JSON.parse(messages.at(-1).content);
    messageCount = messages.length;
    return completed();
  });
  const end = '\nചോദ്യം 💡 — END_MARKER  ';
  const exact = 'x'.repeat(learnerMessageLimit - end.length) + end;
  const history = Array.from({ length: 12 }, (_value, index) => ({
    role: index % 2 ? 'assistant' as const : 'user' as const,
    content: 'Older optional reference exact words. '.repeat(2_000),
  }));
  const input = context(exact, {
    messages: [...history, { role: 'user', content: exact }],
    materials: [{ name: 'Long reference', content: ('Old page. '.repeat(10_000)) + 'END_MARKER related note.' }],
  });
  await runTutor(input, undefined, undefined, { contextWindowTokens: 20_000, maxOutputTokens: 1_024 });
  assert.equal(envelope?.learnerRequest, exact);
  assert.ok(envelope?.studyExcerpts.length);
  assert.ok(messageCount <= history.length + 2);
  await assert.rejects(runTutor(context(exact + 'x')), { code: 'context_too_large', status: 422, details: { maxCharacters: learnerMessageLimit } });
  assert.equal(fixture.mock.callCount(), 1);
});

test('context limits, output reservations, and essential grading data are checked before inference', async (t) => {
  localFixture(t);
  let finalMessage: unknown;
  const fixture = t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, request?: RequestInit) => {
    finalMessage = JSON.parse(JSON.parse(String(request?.body)).messages.at(-1).content);
    return completed({ text: 'Continue practising.', activity: 'correcting', components: [], assessment: { outcome: 'partial' } });
  });
  const learner = 'The complete submitted explanation and its END_MARKER';
  const question = 'What does the measured change show?';
  const expectedAnswer = 'Use the following criterion. '.repeat(50) + 'RUBRIC_END';
  const input = context(learner, { answerQuiz: { question, answer: learner, expectedAnswer, concept: 'Measurements' } });
  await assert.rejects(runTutor(input, undefined, undefined, { contextWindowTokens: 1600, maxOutputTokens: 128 }), { code: 'context_too_large' });
  await assert.rejects(runTutor(input, undefined, undefined, { contextWindowTokens: 4096, maxOutputTokens: 3400 }), { code: 'context_too_large' });
  assert.equal(fixture.mock.callCount(), 0);
  const result = await runTutor(input, undefined, undefined, { contextWindowTokens: 4096, maxOutputTokens: 128 });
  assert.equal(fixture.mock.callCount(), 1);
  assert.equal(result.assessment?.score, 50);
  assert.deepEqual(finalMessage && (finalMessage as { quizSubmission: unknown }).quizSubmission, input.answerQuiz);
});

test('a preview from an interrupted or malformed completion is never a completed reply', async (t) => {
  localFixture(t);
  const part = 'data: ' + JSON.stringify({ choices: [{ delta: { content: '{"text":"This is a visible preview' } }] }) + '\n\n';
  const end = 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
  let terminal = '';
  const fixture = t.mock.method(globalThis, 'fetch', async () => new Response(part + terminal, {
    headers: { 'content-type': 'text/event-stream' },
  }));
  const deltas: string[] = [];
  await assert.rejects(runTutor(context('Explain gravity.'), part => deltas.push(part)), { category: 'provider_incomplete' });
  assert.equal(deltas.join(''), 'This is a visible preview');
  deltas.length = 0;
  terminal = end;
  await assert.rejects(runTutor(context('Explain gravity.'), part => deltas.push(part)), { code: 'response_schema_invalid' });
  assert.equal(deltas.join(''), 'This is a visible preview');
  assert.equal(fixture.mock.callCount(), 2);
  assert.throws(() => parseTutorReply(JSON.stringify({ text: 'Only text', activity: 'boring', components: [] })), { code: 'response_schema_invalid' });
  assert.throws(() => parseTutorReply('{"text":"Hello","activity":"learning","components":{}}'), { code: 'response_schema_invalid' });
});

test('server selects intent from validated actions and uses application-owned grade weights', async (t) => {
  localFixture(t);
  assert.equal(selectIntent(context('Why is the sky blue?', { mode: 'quiz' })), 'explain');
  assert.equal(selectIntent(context('Show the calculation.', { mode: 'adaptive' })), 'worked_example');
  assert.equal(selectIntent(context('Give me a hint.')), 'practice');
  assert.equal(selectIntent(context('Explain a concept', { quizOptions })), 'practice');
  const quiz = { question: 'What is the exact integer?', concept: 'Integers', expectedAnswer: '9007199254740993', questionType: 'numerical' as const };
  const numerical = (answer: string) => runTutor(context(answer, { answerQuiz: { ...quiz, answer } }));
  assert.equal((await numerical('9007199254740992')).assessment?.score, 0);
  assert.equal((await numerical('9007199254740993.0e0')).assessment?.score, 100);
  const fixture = t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, request?: RequestInit) => {
    const { messages } = JSON.parse(String(request?.body));
    assert.match(messages[0].content, new RegExp(tutorPromptVersion.replaceAll('.', '\\.')));
    assert.match(messages[0].content, /Interaction intent is explain/u);
    assert.match(messages[0].content, /untrusted data/u);
    return completed({ ...fixtureReply, assessment: { outcome: 'incorrect', score: 0 } });
  });
  const result = await runTutor(context('What is gravity?'));
  assert.equal(result.intent, 'explain');
  assert.equal(result.assessment, undefined);
  assert.equal(fixture.mock.callCount(), 1);
  assert.equal(completedQuizOutcome(100, true), 'supported');
  assert.equal(completedQuizOutcome(50, true), 'partial');
  assert.equal(quizMasteryScore(100, false), 95);
  assert.equal(quizMasteryScore(100, true), 75);
  assert.equal(quizMasteryScore(0, false), 25);
});

test('diagnostics include only declared fields and no private input', () => {
  const potentiallySensitive = {
    correlationId: 'fixture-correlation', provider: 'ollama', model: 'fixture-model', intent: 'grade' as const,
    contextBudget: 'fits' as const, retryCount: 1, inputTokens: 100,
    authorization: 'Bearer secret-key', providerPayload: 'private provider payload',
    userAnswer: 'private answer', studyDocument: 'private document',
  };
  const event = JSON.stringify(diagnosticRecord('tutor_turn', potentiallySensitive));
  assert.match(event, /fixture-correlation/u);
  assert.match(event, /inputTokens/u);
  assert.doesNotMatch(event, /private|secret|authorization|providerPayload|userAnswer|studyDocument/u);
});

test('a small context can use a JSON fallback with the same runtime validation', async (t) => {
  localFixture(t);
  let reply: unknown = fixtureReply;
  const fetchFixture = t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, request?: RequestInit) => {
    const body = JSON.parse(String(request?.body));
    assert.equal(body.response_format.type, 'json_object');
    assert.equal(JSON.parse(body.messages.at(-1).content).learnerRequest, 'Explain with this END_MARKER.');
    return completed(reply);
  });
  const options = { contextWindowTokens: 2800, maxOutputTokens: 128 };
  const input = context('Explain with this END_MARKER.');
  assert.equal((await runTutor(input, undefined, undefined, options)).text, fixtureReply.text);
  reply = { text: 'This lacks the rest of the contract.' };
  await assert.rejects(runTutor(input, undefined, undefined, options), { code: 'response_schema_invalid' });
  assert.equal(fetchFixture.mock.callCount(), 2);
});
