import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { defaultQuizOptions } from '../shared/quiz';
import { runTutor, type TutorInput } from '../server/tutor';

const provider = { id: 'ollama', model: 'fixtures/adaptive-test' } as const;

function stubTutor(t: TestContext, response: (request: { messages: { content: string }[]; response_format: { json_schema: { schema: Record<string, unknown> } } }) => unknown) {
  const previous = process.env.OLLAMA_BASE_URL;
  process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:46321';
  t.after(() => {
    if (previous === undefined) delete process.env.OLLAMA_BASE_URL;
    else process.env.OLLAMA_BASE_URL = previous;
  });
  return t.mock.method(globalThis, 'fetch', async (_request: string | URL | Request, options?: RequestInit) => {
    const content = JSON.stringify(response(JSON.parse(String(options?.body))));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] });
  });
}

test('adaptive progress uses a private grading rubric and validates a fresh concept and question before streaming', async t => {
  const oldQuestion = 'Which part of a water wheel speeds up?';
  const privateRubric = 'The explanation must link direction to the sign of the slope.';
  const question = 'How can you tell that the water level is falling from a graph of depth over time?';
  let requests = 0;
  const stub = stubTutor(t, ({ messages, response_format }) => {
    const data = JSON.parse(messages.at(-1)!.content);
    assert.deepEqual(data.teachingAction, { kind: 'progress', priorConcept: 'Water wheels' });
    assert.deepEqual(data.recentQuizQuestions, [oldQuestion]);
    assert.match(data.operation, /next useful related skill/u);
    assert.ok(response_format.json_schema.schema);
    const fresh = ++requests > 1;
    return {
      text: privateRubric,
      activity: 'learning',
      components: [{
        type: 'quiz', title: 'Read the graph', concept: fresh ? 'Interpreting slope' : 'Water wheels',
        question: fresh ? question : 'Which part of a WATER WHEEL speeds up!', options: [], explanation: privateRubric,
        hints: [privateRubric, 'Look at how depth changes as time advances.'],
      }],
    };
  });
  const visible: string[] = [];
  const reply = await runTutor({
    mode: 'adaptive', provider, messages: [{ role: 'user', content: 'Next' }],
    teachingAction: { kind: 'progress', priorConcept: 'Water wheels', previousQuestions: [oldQuestion] },
  }, text => visible.push(text));

  assert.equal(stub.mock.callCount(), 2);
  assert.equal(reply.intent, 'practice');
  assert.equal(reply.activity, 'progressing');
  assert.deepEqual(visible, ['Here’s a question to try.']);
  assert.deepEqual(reply.components, [{
    type: 'quiz', title: 'Read the graph', concept: 'Interpreting slope', question, options: [], explanation: privateRubric,
    hints: ['Look at how depth changes as time advances.'],
  }]);
});

test('adaptive written feedback returns a rubric-backed hint and discards a leaked or malformed hint', async t => {
  const expectedAnswer = 'Expected answer: Paris (the capital of France).';
  let targetedHint: string | number = 'Think about where the national government is based.';
  stubTutor(t, ({ messages }) => {
    assert.equal(JSON.parse(messages.at(-1)!.content).quizSubmission.expectedAnswer, expectedAnswer);
    return {
      text: expectedAnswer, activity: 'correcting', components: [],
      assessment: { outcome: 'partial', missedCriterion: 'Name the actual capital city.', targetedHint },
    };
  });
  const input: TutorInput = {
    mode: 'quiz', provider, messages: [{ role: 'user', content: 'Lyon' }],
    answerQuiz: { question: 'What city is the capital of France?', concept: 'Capital cities', answer: 'Lyon', expectedAnswer, adaptive: true, allowRetry: true },
  };

  const reply = await runTutor(input);
  assert.equal(reply.text, targetedHint);
  assert.deepEqual(reply.assessment, { concept: 'Capital cities', score: 50, missedCriterion: 'Name the actual capital city.' });
  targetedHint = 'You need the city Paris.';
  const visible: string[] = [];
  assert.equal((await runTutor(input, text => visible.push(text))).text, 'This answer needs another try. Use a hint if you’re stuck.');
  assert.doesNotMatch(visible.join(''), /Paris/u);
  targetedHint = 12;
  const recovered = await runTutor(input);
  assert.equal(recovered.assessment?.score, 50);
  assert.equal(recovered.text, 'This answer needs another try. Use a hint if you’re stuck.');
});

test('adaptive cloze retains the selected format and materials-only source validation', async t => {
  const quote = 'The stored energy of water at height is gravitational potential energy.';
  let supported = true;
  let beforeBlank = 'Water stored at a height has';
  stubTutor(t, ({ messages }) => {
    assert.equal(JSON.parse(messages.at(-1)!.content).teachingAction.concept, 'Mechanical energy');
    return {
      text: 'Try filling the blank.', activity: 'learning',
      components: [{ type: 'quiz', title: 'Energy', beforeBlank, missingWords: 'gravitational potential energy', options: [] }],
      materialEvidence: [{ id: 'M1', quote: supported ? quote : 'The opposite of the given text.' }],
    };
  });
  const input: TutorInput = {
    mode: 'quiz', provider, messages: [{ role: 'user', content: 'Quiz me about energy.' }],
    quizOptions: { ...defaultQuizOptions, questionType: 'fill-in-the-blank' },
    materials: [{ name: 'Energy notes', content: quote }], sourceMode: 'materials',
    teachingAction: { kind: 'diagnose', skill: { concept: 'Mechanical energy' } },
  };

  const reply = await runTutor(input);
  assert.equal(reply.activity, 'assessing');
  assert.match(reply.text, /Study excerpts provided: Energy notes/u);
  assert.deepEqual(reply.components, [{
    type: 'quiz', title: 'Energy', question: 'Water stored at a height has ____.', options: [],
    explanation: 'gravitational potential energy', concept: 'Mechanical energy',
  }]);
  supported = false;
  const ungrounded = await runTutor(input);
  assert.match(ungrounded.text, /study materials do not state enough/u);
  assert.deepEqual(ungrounded.components, []);

  supported = true;
  beforeBlank = 'Gravitational Potential Energy is also called';
  await assert.rejects(runTutor(input), { code: 'response_schema_invalid' });
});

test('a signed numerical answer does not suppress a genuinely different worked example', async t => {
  const text = 'In the first example, the temperature drops from 10 degrees to 6. Since 6 < 10 and elapsed time > 0, the change is −4.';
  stubTutor(t, () => ({
    text, activity: 'learning',
    components: [{ type: 'quiz', title: 'Change over time', question: 'It starts at 2 °C and reaches 6 °C. What is the signed change in degrees?',
      options: [], explanation: '+4', concept: 'Signed change' }],
  }));
  const reply = await runTutor({
    mode: 'adaptive', provider, messages: [{ role: 'user', content: 'Next' }],
    teachingAction: { kind: 'worked_example', skill: { concept: 'Signed change' } },
  });
  assert.equal(reply.text, text);
  assert.equal(reply.activity, 'learning');
  assert.equal(reply.components.length, 1);
});
