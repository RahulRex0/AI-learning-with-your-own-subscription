import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type RequestListener, type Server } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import pg from 'pg';
import { reviewSchedule } from '../server/learning.js';
import { learnerMessageLimit } from '../shared/protocol.js';

test('review intervals grow on recall and shrink for relearning', () => {
  const week = reviewSchedule('good', { interval_days: 1, ease: 2.5, repetitions: 1 }, 0);
  assert.equal(week.interval, 6);
  assert.equal(week.repetitions, 2);
  const again = reviewSchedule('again', { interval_days: 6, ease: week.ease, repetitions: 2 }, 0);
  assert.equal(again.interval, 0);
  assert.equal(again.repetitions, 0);
  assert.equal(again.dueAt.getTime(), 600_000);
  assert.ok(again.ease < week.ease);
});

async function serve(handler: RequestListener) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return { server, port: address.port };
}

async function close(server: Server) {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function temporaryPdf(text: string) {
  const stream = `BT /F1 12 Tf 60 740 Td (${text}) Tj ET\n`;
  const bodies = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const [index, body] of bodies.entries()) {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  }
  const xref = pdf.length;
  pdf += 'xref\n0 6\n0000000000 65535 f \n';
  pdf += offsets.slice(1).map((offset) => String(offset).padStart(10, '0') + ' 00000 n \n').join('');
  pdf += `trailer\n<< /Root 1 0 R /Size 6 >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf).toString('base64');
}

const testDatabase = process.env.TEST_DATABASE_URL;
test('PostgreSQL-backed study workflows, provider transport and account isolation', {
  skip: testDatabase ? false : 'Set TEST_DATABASE_URL to run the isolated PostgreSQL integration test.',
  timeout: 30_000,
}, async () => {
  assert.ok(testDatabase);
  const schema = 'study_test_' + randomUUID().replaceAll('-', '');
  const admin = new pg.Client({ connectionString: testDatabase });
  await admin.connect();
  await admin.query('CREATE SCHEMA ' + schema);
  const database = new URL(testDatabase);
  database.searchParams.set('options', '-c search_path=' + schema);

  const upstreamRequests: { url: string; body: string }[] = [];
  const heldRequests = new Map<string, () => void>();
  let fixtureFailures = 0;
  let incompleteAttempts = 0;
  const configuredQuestions = [
    { concept: 'Average acceleration', question: 'Which measure compares change in velocity to elapsed time?' },
    { concept: 'Constant velocity', question: 'What happens to acceleration at a constant velocity?' },
    { concept: 'Braking', question: 'Which direction does acceleration point while braking?' },
  ];
  const teachingConcept = 'Shortest paths in unweighted graphs';
  const teachingQuestions: Record<string, string> = {
    diagnose: 'Why might depth-first search reach its destination along a longer route?',
    hint: 'Every elevator ride connects two floors. How would you minimize the number of rides?',
    worked_example: 'Two corridors lead to an exit in one and three moves. How should the search visit the rooms?',
    independent_practice: 'In a graph of directly connected towns, how can you minimize the number of roads traveled?',
    transfer: 'Every move on a board costs one turn. How would you find the fewest turns to reach the target?',
    delayed: 'Each bus transfer has the same cost. What algorithm would minimize transfers and why?',
  };
  const repeatRetention = 'A robot crosses links of equal length. How should it find the fewest crossings to a charging station?';
  const teachingRubric = 'Use a FIFO queue to explore vertices in increasing distance from the source.';
  const teachingSourceQuote = 'Breadth-first search finds shortest paths when all edges have equal cost.';
  const forceCalculation = 'Teach me how to calculate force for a 2 kg cart accelerating at 3 m/s². Show the calculation.';
  const graphLesson = 'In this map, every connection counts as one step. For example, a direct route from A to B takes one step. A route through C takes two steps, so the direct route is shorter.';
  const graphPlan = {
    type: 'roadmap',
    title: 'Find the shortest route',
    steps: [
      { title: 'Count the connections', concept: 'Unweighted graphs', description: 'Count each connection as one step.' },
      { title: 'Search one layer at a time', concept: teachingConcept, description: 'Visit places one step away before places two steps away.' },
      { title: 'Write the search in code', concept: 'Breadth-first search', description: 'Keep a list of places still to visit.' },
    ],
  };
  let configuredIndex = 0;
  // This upstream is a test fixture for transport and persistence, never a tutor implementation.
  const upstream = await serve(async (request, response) => {
    if (request.url?.startsWith('/search')) {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ results: [{ title: 'MIT OpenCourseWare', url: 'https://ocw.mit.edu/', content: 'Open educational resources.' }] }));
      return;
    }
    if (request.method === 'GET') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ data: [{ id: 'test-model' }] }));
      return;
    }
    let body = '';
    for await (const part of request) body += part;
    upstreamRequests.push({ url: request.url ?? '', body });
    const { messages } = JSON.parse(body);
    const { learnerRequest, operation, quizTopic, quizSubmission, studyExcerpts, teachingAction, recentQuizQuestions } = JSON.parse(messages.at(-1).content);
    const continuing = typeof quizTopic === 'string';
    if (learnerRequest.startsWith('Hold this fixture:')) {
      await new Promise<void>(resolve => { heldRequests.set(learnerRequest, resolve); });
      if (response.destroyed) return;
    }
    if (learnerRequest === 'Retry after a fixture outage.' && fixtureFailures++ === 0) {
      response.writeHead(503).end();
      return;
    }
    function delta(text: string) {
      response.write('data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\n');
    }
    function stop() {
      response.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n');
      response.end('data: [DONE]\n\n');
    }
    const malformed = learnerRequest === 'Explain the malformed reply fixture.';
    if (malformed || learnerRequest === 'Explain the interrupted reply fixture.' && incompleteAttempts++ === 0) {
      response.setHeader('content-type', 'text/event-stream');
      delta('{"text":"Preview from an unfinished answer.","activity":"learning","components":[');
      if (malformed) stop();
      else response.end();
      return;
    }
    if (quizSubmission?.answer === 'Return invalid fixture feedback.') {
      response.setHeader('content-type', 'text/event-stream');
      delta(JSON.stringify({ text: 'This is an invalid grade.', activity: 'assessing', components: [], assessment: { score: 100 } }));
      stop();
      return;
    }
    const configured = messages[0].content.includes('Use the selected intermediate difficulty.');
    const configuredWritten = messages[0].content.includes('Use the selected beginner difficulty.');
    const written = learnerRequest.startsWith('Create one open-ended quiz question');
    const nextWritten = continuing && operation.includes('Ask for a short written answer.');
    const grading = Boolean(quizSubmission);
    const missedShortestPath = quizSubmission?.adaptive && quizSubmission.answer.startsWith('Use a stack');
    const materialEvidence = studyExcerpts?.[0]?.excerpt.includes(teachingSourceQuote)
      ? [{ id: studyExcerpts[0].id, quote: teachingSourceQuote }] : undefined;
    const reply = JSON.stringify(quizSubmission?.adaptive ? {
      text: teachingRubric,
      activity: missedShortestPath ? 'correcting' : 'assessing',
      components: [],
      assessment: missedShortestPath ? {
        outcome: 'incorrect',
        misconception: 'The first path found by a depth-first search may be longer.',
        missedCriterion: 'Account for the order in which nodes are first visited.',
        targetedHint: 'Compare the lengths of the routes before deciding which order to explore.',
      } : { outcome: 'correct' },
    } : teachingAction?.kind === 'adaptive_lesson' ? {
      text: graphLesson,
      activity: 'learning',
      components: [graphPlan],
      materialEvidence,
    } : teachingAction?.kind === 'lesson' ? {
      text: learnerRequest === forceCalculation ? 'Multiply the mass by the acceleration to get 6 N.' : graphLesson,
      activity: 'learning',
      components: [],
      materialEvidence,
    } : teachingAction ? {
      text: teachingAction.kind === 'worked_example'
        ? 'Consider a room with a direct exit and a hallway that reaches the same exit after two doors. Count the doors along each route first.'
        : 'Try a fresh problem.',
      activity: 'practicing',
      materialEvidence,
      components: [{
        type: 'quiz', title: 'Graph paths', concept: teachingConcept,
        question: teachingAction.kind === 'delayed' && recentQuizQuestions.includes(teachingQuestions.delayed)
          ? repeatRetention : teachingQuestions[teachingAction.kind],
        options: [],
        explanation: teachingRubric, hints: ['Think about how many moves each visited room is from the start.'],
      }],
    } : learnerRequest === 'Make 2 flashcards for the current step.' ? {
      text: 'Here are two cards to review the current step.',
      activity: 'reviewing',
      components: [{
        type: 'flashcards', title: 'Searching one layer at a time',
        cards: [
          { front: 'Which places do you check first?', back: 'The places one step away.' },
          { front: 'When do you check places two steps away?', back: 'After every place one step away.' },
        ],
      }],
    } : learnerRequest === 'Explain what an unweighted edge means.' || learnerRequest.startsWith('Review my answer') ? {
      text: 'Every edge counts as one step.', activity: 'learning', components: [],
    } : grading ? {
      text: 'Correct. Acceleration is the change in velocity over time.',
      activity: 'assessing',
      components: [],
      assessment: { outcome: quizSubmission.answer === 'Speed changes.' ? 'partial' : 'correct', misconception: 'Check the rate of change.' },
    } : configured ? {
      text: 'Answer key that should stay private.',
      activity: 'assessing',
      components: [{ type: 'quiz', title: 'Configured motion quiz', ...configuredQuestions[configuredIndex++],
        options: ['First choice', 'Second choice', 'Third choice'], correctIndex: 0,
        hints: ['Compare velocity and time.'], explanation: 'A private model answer.' }],
    } : configuredWritten ? {
      text: 'Try the configured fill-in.',
      activity: 'assessing',
      components: [{ type: 'quiz', title: 'Configured acceleration quiz', concept: 'Time',
        beforeBlank: continuing ? 'The SI unit m/s² measures' : 'Velocity changes over',
        missingWords: continuing ? 'acceleration' : 'time', options: [] }],
    } : written || nextWritten ? {
      text: 'Try the written question.',
      activity: 'assessing',
      components: [{
        type: 'quiz', title: 'Motion check', concept: 'Acceleration',
        question: nextWritten ? 'What changes when a bicycle speeds up?' : 'What is the rate of change of velocity?',
        options: [], explanation: 'Acceleration is the change in velocity over time.',
      }],
    } : learnerRequest === 'Create a multiple-choice quiz on motion.' ? {
      text: 'Try the signed-number question.',
      activity: 'assessing',
      components: [{
        type: 'quiz', title: 'Directed differences', concept: 'Signed numbers',
        question: 'An object moves from position −2 to −4. What is its displacement?',
        options: ['2', '-2', '0'], correctIndex: 1, explanation: 'Subtract the initial position from the final position.',
      }],
    } : {
      text: 'Consider how the velocity changes over time.',
      activity: 'learning',
      ...(learnerRequest === 'Explain acceleration using this source.' && {
        materialEvidence: [{ id: 'M1', quote: 'Acceleration is the slope of the velocity graph.' }],
      }),
      components: [
        { type: 'flashcards', title: 'Velocity cards', cards: [{ front: 'Rate of change of velocity?', back: 'Acceleration', concept: 'Acceleration' }] },
        { type: 'quiz', title: 'Motion check', question: continuing ? 'What does a flat velocity line tell you?' : 'What does the slope measure?', options: continuing ? ['Constant velocity', 'Increasing velocity'] : ['Velocity', 'Acceleration'], correctIndex: continuing ? 0 : 1, hints: ['Compare changes over time.', 'Consider the vertical and horizontal axes.'], explanation: continuing ? 'A flat velocity line means the velocity is constant.' : 'The slope measures acceleration.', concept: 'Acceleration' },
        { type: 'roadmap', title: 'Motion roadmap', steps: [{ title: 'Acceleration', description: 'Interpret the rate of change of velocity.', minutes: 15 }] },
        { type: 'simulation', title: 'Motion', kind: 'velocity' },
      ],
    });
    response.setHeader('content-type', 'text/event-stream');
    for (const text of [reply.slice(0, 51), reply.slice(51)]) delta(text);
    stop();
  });

  const unused = await serve((_request, response) => response.end());
  await close(unused.server);
  const url = 'http://127.0.0.1:' + unused.port;
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    env: {
      ...process.env,
      APP_ORIGIN: '',
      DATABASE_URL: database.toString(),
      PORT: String(unused.port),
      HOST: '127.0.0.1',
      WEB_HOST: '127.0.0.1',
      WEB_PORT: '5173',
      TRUST_PROXY_HOPS: '0',
      SECURE_COOKIES: 'false',
      STUDY_ALLOW_GUESTS: 'true',
      STUDY_TRUSTED_LOCAL_INFERENCE: 'true',
      STUDY_CONTEXT_WINDOW_TOKENS: '16384',
      OLLAMA_BASE_URL: 'http://127.0.0.1:' + upstream.port,
      OLLAMA_MODEL: 'test-model',
      OLLAMA_API_KEY: '',
      OPENAI_COMPATIBLE_BASE_URL: 'http://127.0.0.1:' + upstream.port + '/v1',
      OPENAI_COMPATIBLE_MODEL: 'test-model',
      OPENAI_COMPATIBLE_API_KEY: '',
      STUDY_SEARCH_PROVIDER: 'searxng',
      SEARXNG_URL: 'http://127.0.0.1:' + upstream.port,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }) as ChildProcess;
  let logs = '';
  child.stdout?.on('data', (line) => { logs += line; });
  child.stderr?.on('data', (line) => { logs += line; });

  function client() {
    let cookie = '';
    async function request(path: string, method = 'GET', body?: object, origin = 'http://127.0.0.1:5173') {
      const response = await fetch(url + '/api' + path, {
        method,
        headers: { ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}), origin },
        body: body ? JSON.stringify(body) : undefined,
      });
      const issued = response.headers.getSetCookie()[0];
      if (issued) cookie = issued.split(';')[0];
      return response;
    }
    async function json(path: string, code = 200, method = 'GET', body?: object) {
      const response = await request(path, method, body);
      const data = await response.json();
      assert.equal(response.status, code, JSON.stringify(data) + '\n' + logs);
      return data;
    }
    return { request, json };
  }

  try {
    for (let count = 0; count < 120; count++) {
      if ((await fetch(url + '/api/health').catch(() => undefined))?.ok) break;
      if (count === 119) assert.fail('Study API failed to start.\n' + logs);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const learner = client();
    const outsider = client();
    const anonymous = await learner.request('/workspace');
    assert.equal(anonymous.status, 401);
    assert.deepEqual(anonymous.headers.getSetCookie(), []);
    assert.equal((await anonymous.json()).code, 'workspace_guest_available');
    assert.equal((await learner.request('/auth/guest', 'POST', {}, 'https://outside.example')).status, 403);
    assert.equal((await fetch(url + '/api/auth/guest', { method: 'POST' })).status, 403);
    assert.equal((await admin.query(`SELECT count(*)::int AS count FROM ${schema}.users`)).rows[0].count, 0);
    await learner.json('/auth/guest', 201, 'POST', {});
    await outsider.json('/auth/guest', 201, 'POST', {});
    const initial = await learner.json('/workspace');
    const stranger = await outsider.json('/workspace');
    assert.ok(initial.user.isGuest);
    assert.notEqual(initial.user.id, stranger.user.id);
    const blocked = await learner.request('/projects', 'POST', { title: 'CSRF' }, 'https://outside.example');
    assert.equal(blocked.status, 403);

    const originalProject = await learner.json('/projects', 201, 'POST', { title: 'Original project' });
    const destination = await learner.json('/projects', 201, 'POST', { title: 'Destination project' });
    const moving = await learner.json('/sessions', 201, 'POST', { projectId: originalProject.id });
    const attachedMaterial = await learner.json('/materials', 201, 'POST', {
      name: 'moving.txt', mimeType: 'text/plain', content: 'A session attachment.',
      sessionId: moving.id, projectId: destination.id,
    });
    const attachedNote = await learner.json('/notes', 201, 'POST', {
      title: 'Moving note', content: 'A session note.', sessionId: moving.id, projectId: destination.id,
    });
    assert.equal(attachedMaterial.projectId, originalProject.id);
    assert.equal(attachedNote.projectId, originalProject.id);
    await learner.json('/sessions/' + moving.id, 200, 'PATCH', { projectId: destination.id });
    const moved = await learner.json('/sessions/' + moving.id);
    assert.equal(moved.materials[0].projectId, destination.id);
    assert.equal(moved.notes[0].projectId, destination.id);
    await learner.json('/sessions/' + moving.id, 200, 'PATCH', { projectId: null });
    assert.equal((await learner.json('/materials/' + attachedMaterial.id)).projectId, null);
    assert.equal((await learner.json('/notes/' + attachedNote.id)).projectId, null);
    await learner.json('/sessions/' + moving.id, 200, 'PATCH', { projectId: destination.id });

    // Simulate resources written before sessions and their attachments moved together.
    await admin.query(`UPDATE ${schema}.materials SET project_id=$2 WHERE id=$1`, [attachedMaterial.id, originalProject.id]);
    await admin.query(`UPDATE ${schema}.notes SET project_id=$2 WHERE id=$1`, [attachedNote.id, originalProject.id]);
    assert.equal((await learner.json('/materials/' + attachedMaterial.id)).projectId, destination.id);
    assert.equal((await learner.json('/notes/' + attachedNote.id)).projectId, destination.id);
    const movedWorkspace = await learner.json('/workspace');
    assert.equal(movedWorkspace.materials[0].projectId, destination.id);
    assert.equal(movedWorkspace.notes[0].projectId, destination.id);
    const movedExport = await learner.json('/export');
    assert.equal(movedExport.materials[0].projectId, destination.id);
    assert.equal(movedExport.notes[0].projectId, destination.id);

    assert.equal((await learner.request('/sessions/' + moving.id, 'DELETE')).status, 204);
    const detachedNote = await learner.json('/notes/' + attachedNote.id);
    assert.equal(detachedNote.sessionId, null);
    assert.equal(detachedNote.projectId, destination.id);
    assert.equal((await learner.request('/notes/' + attachedNote.id, 'DELETE')).status, 204);

    const ratedDeck = await learner.json('/decks/import', 201, 'POST', {
      title: 'Review ratings', text: 'What is a joule?\tA unit of energy.', projectId: originalProject.id,
    });
    await admin.query(
      `UPDATE ${schema}.artifacts SET component=jsonb_set(component,'{cards,0,concept}',to_jsonb('Review fixture'::text)) WHERE id=$1`,
      [ratedDeck.artifact.id],
    );
    const ratingPath = '/artifacts/' + ratedDeck.artifact.id + '/review';
    const againRating = await learner.json(ratingPath, 200, 'POST', { cardIndex: 0, rating: 'again' });
    assert.deepEqual(await learner.json(ratingPath, 200, 'POST', { cardIndex: 0, rating: 'again' }), againRating);
    const easyRating = await learner.json(ratingPath, 200, 'POST', { cardIndex: 0, rating: 'easy' });
    assert.equal(easyRating.lastRating, 'easy');
    assert.equal(easyRating.interval, 4);
    assert.deepEqual(await learner.json(ratingPath, 200, 'POST', { cardIndex: 0, rating: 'easy' }), easyRating);
    const ratedWorkspace = await learner.json('/workspace');
    assert.equal(ratedWorkspace.knowledge.find((item: { concept: string }) => item.concept === 'Review fixture').evidenceCount, 2);
    assert.equal((await learner.request('/sessions/' + ratedDeck.session.id, 'DELETE')).status, 204);

    assert.equal((await learner.request('/projects/' + originalProject.id, 'DELETE')).status, 204);
    assert.equal((await learner.request('/projects/' + destination.id, 'DELETE')).status, 204);

    const project = await learner.json('/projects', 201, 'POST', { title: 'Mechanics', color: '#7755cc' });
    assert.equal(project.color, '#7755cc');
    const workspaceSession = await learner.json('/sessions', 201, 'POST', { mode: 'adaptive', projectId: project.id });
    const note = await learner.json('/notes', 201, 'POST', { title: 'Notes', content: 'Start with the slope', sessionId: workspaceSession.id });
    assert.equal((await learner.json('/notes/' + note.id, 200, 'PATCH', { content: 'Compare slope and area.' })).content, 'Compare slope and area.');
    await outsider.json('/sessions/' + workspaceSession.id, 404);
    await outsider.json('/notes/' + note.id, 404);
    await outsider.json('/sessions', 404, 'POST', { mode: 'plan', projectId: project.id });

    const imported = await learner.json('/decks/import', 201, 'POST', {
      title: 'Electromagnetism', text: 'Front\tBack\nUnit of charge?\tCoulomb', projectId: project.id,
    });
    assert.equal(imported.session.mode, 'flashcards');
    assert.equal(imported.session.projectId, project.id);
    assert.deepEqual(imported.artifact.component.cards, [{ front: 'Unit of charge?', back: 'Coulomb' }]);
    const importedSession = await learner.json('/sessions/' + imported.session.id);
    assert.equal(importedSession.messages[0].role, 'user');
    assert.equal(importedSession.artifacts[0].id, imported.artifact.id);
    await outsider.json('/sessions/' + imported.session.id, 404);
    await outsider.json('/decks/import', 404, 'POST', { text: 'Q\tA', projectId: project.id });
    await learner.json('/decks/import', 422, 'POST', { text: 'missing separator' });
    assert.equal(upstreamRequests.length, 0);

    await learner.json('/materials', 400, 'POST', {
      name: 'missing.pdf', mimeType: 'application/pdf', sessionId: workspaceSession.id, content: 'Not a PDF.',
    });
    const plain = await learner.json('/materials', 201, 'POST', {
      name: 'exercise.json', mimeType: 'application/json', content: 'a'.repeat(240_010),
    });
    assert.equal((await learner.json('/materials/' + plain.id)).content.length, 240_000);
    const material = await learner.json('/materials', 201, 'POST', {
      name: 'motion.pdf', mimeType: 'application/pdf', sessionId: workspaceSession.id,
      base64: temporaryPdf('Acceleration is the slope of the velocity graph.'),
    });
    await outsider.json('/materials/' + material.id, 404);
    assert.match((await learner.json('/materials/' + material.id)).content, /\[Page 1\][\s\S]*Acceleration/);
    const discovered = await learner.json('/providers/ollama/models', 200, 'POST', {});
    assert.deepEqual(discovered.models, ['test-model']);

    const provider = { id: 'ollama', model: 'test-model' };
    const compatible = { ...provider, id: 'compatible', credentialSource: 'instance' };
    await learner.json('/sessions/' + workspaceSession.id + '/messages', 403, 'POST', {
      provider: compatible, content: 'Cloud consent test.',
    });
    const reply = await learner.request('/sessions/' + workspaceSession.id + '/messages', 'POST', {
      content: 'Explain acceleration using this source.', provider, mode: 'personal', sourceMode: 'materials',
    });
    assert.equal(reply.status, 200);
    assert.match(reply.headers.get('content-type') ?? '', /application\/x-ndjson/);
    const events = (await reply.text()).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
    assert.ok(events.some((event) => event.type === 'delta'));
    const complete = events.at(-1);
    assert.equal(complete.type, 'done', JSON.stringify(complete) + '\n' + logs);
    assert.equal(complete.session.mode, 'personal');
    assert.equal(upstreamRequests.length, 1);
    const firstPrompt = JSON.parse(JSON.parse(upstreamRequests[0].body).messages.at(-1).content);
    assert.equal(firstPrompt.studyExcerpts[0].page, undefined);
    assert.equal(firstPrompt.studyExcerpts[0].name, 'motion.pdf');
    assert.match(complete.assistantMessage.content, /motion\.pdf, page 1\./u);
    assert.ok(!upstreamRequests[0].body.includes(stranger.user.id));
    const deck = complete.artifacts.find((item: { component: { type: string } }) => item.component.type === 'flashcards');
    const quiz = complete.artifacts.find((item: { component: { type: string } }) => item.component.type === 'quiz');
    const roadmap = complete.artifacts.find((item: { component: { type: string } }) => item.component.type === 'roadmap');
    assert.ok(deck && quiz && roadmap);
    assert.equal(quiz.component.correctIndex, undefined);
    assert.equal(quiz.component.explanation, undefined);
    assert.equal(quiz.component.hints, undefined);
    await outsider.json('/artifacts/' + quiz.id + '/quiz', 404, 'POST', { action: 'answer', answer: 0 });
    const wrong = await learner.json('/artifacts/' + quiz.id + '/quiz', 200, 'POST', { action: 'answer', answer: 0 });
    assert.equal(wrong.artifact.state.correct, false);
    assert.equal(wrong.artifact.state.correctIndex, undefined);
    await learner.json('/sessions/' + workspaceSession.id + '/messages', 409, 'POST', { content: 'Next question', provider, continueQuizId: quiz.id });
    const hint = await learner.json('/artifacts/' + quiz.id + '/quiz', 200, 'POST', { action: 'hint' });
    assert.equal(hint.artifact.state.hintCount, 1);
    const right = await learner.json('/artifacts/' + quiz.id + '/quiz', 200, 'POST', { action: 'answer', answer: 1 });
    assert.equal(right.artifact.state.correct, true);
    assert.equal(right.artifact.state.correctIndex, 1);
    const rating = await learner.json('/artifacts/' + deck.id + '/review', 200, 'POST', { cardIndex: 0, rating: 'good' });
    assert.equal(rating.interval, 1);
    await learner.json('/artifacts/' + roadmap.id, 200, 'PATCH', {
      state: { completed: [0], schedule: { unauthorized: true } }, stateVersion: roadmap.stateVersion,
    });
    const persisted = await learner.json('/sessions/' + workspaceSession.id);
    assert.equal(persisted.messages.length, 2);
    assert.deepEqual(persisted.artifacts.find((item: { id: string }) => item.id === roadmap.id).state, { completed: [0] });
    const learned = await learner.json('/workspace');
    assert.equal(learned.knowledge[0].evidenceCount, 2);
    assert.equal(learned.knowledge[0].concept, 'Acceleration');
    assert.equal(learned.reviews.length, 1);
    const proof = await learner.json('/knowledge/' + learned.knowledge[0].id + '/evidence');
    assert.equal(proof.evidence.length, 2);
    const linked = await learner.json('/sessions', 201, 'POST', { mode: 'quiz', parentSessionId: workspaceSession.id });
    assert.equal(linked.projectId, project.id);

    const studyAgain = await learner.request('/sessions/' + linked.id + '/messages', 'POST', {
      content: 'Explain acceleration using web research.', provider: compatible, consent: true, search: true,
    });
    const second = (await studyAgain.text()).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).at(-1);
    assert.equal(second.type, 'done', JSON.stringify(second) + '\n' + logs);
    assert.match(upstreamRequests[1].body, /Compare|Explain acceleration using this source/);
    assert.ok(second.artifacts.some((item: { component: { type: string; sources?: Array<{ url: string }> } }) =>
      item.component.type === 'sources' && item.component.sources?.some(source => source.url === 'https://ocw.mit.edu/')));

    await learner.json('/sessions/' + linked.id + '/messages', 404, 'POST', { content: 'Next question', provider, continueQuizId: quiz.id });
    const continued = await learner.request('/sessions/' + workspaceSession.id + '/messages', 'POST', {
      content: 'Next question', provider, continueQuizId: quiz.id,
    });
    const nextTurn = (await continued.text()).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).at(-1);
    assert.equal(nextTurn.type, 'done', JSON.stringify(nextTurn));
    assert.equal(nextTurn.session.id, workspaceSession.id);
    assert.equal(nextTurn.session.mode, 'personal');
    assert.equal(nextTurn.artifacts.find((item: { component: { type: string } }) => item.component.type === 'quiz').component.question, 'What does a flat velocity line tell you?');
    const continuedDetail = await learner.json('/sessions/' + workspaceSession.id);
    assert.equal(continuedDetail.artifacts.find((item: { id: string }) => item.id === quiz.id).state.done, true);
    assert.equal(continuedDetail.artifacts.filter((item: { component: { type: string } }) => item.component.type === 'quiz').length, 2);

    const account = await learner.json('/auth/register', 201, 'POST', { email: 'learner@example.test', password: 'long fixture password', name: 'Example' });
    assert.equal(account.id, initial.user.id);
    assert.equal(account.isGuest, false);
    const registered = await learner.json('/workspace?q=acceleration');
    assert.equal(registered.sessions.length, 2);
    const device = client();
    await device.json('/auth/login', 200, 'POST', { email: 'learner@example.test', password: 'long fixture password' });
    assert.equal((await device.json('/sessions/' + workspaceSession.id)).messages.length, 4);
    assert.equal((await device.json('/export')).evidence.length, 2);

    const writtenSession = await learner.json('/sessions', 201, 'POST', { mode: 'quiz', projectId: project.id });
    const writtenPath = '/sessions/' + writtenSession.id + '/messages';
    async function lastStudyEvent(path: string, body: object) {
      const streamed = await learner.request(path, 'POST', body);
      assert.equal(streamed.status, 200);
      const lines = (await streamed.text()).trim().split('\n');
      return JSON.parse(lines.at(-1) ?? '');
    }
    const writtenQuestion = await lastStudyEvent(writtenPath, { provider, content: 'Create one open-ended quiz question on motion.' });
    const writtenQuiz = writtenQuestion.artifacts[0];
    assert.deepEqual(writtenQuiz.component.options, []);
    await learner.json(writtenPath, 409, 'POST', { provider, continueQuizId: writtenQuiz.id, content: 'Next question' });
    await learner.json(writtenPath, 404, 'POST', { provider, answerQuizId: quiz.id, content: 'Acceleration.' });
    await learner.json('/sessions/' + workspaceSession.id + '/messages', 422, 'POST', {
      provider, answerQuizId: quiz.id, content: 'Acceleration.',
    });
    const beforeMalformedGrade = await learner.json('/sessions/' + writtenSession.id);
    const evidenceBeforeGrade = (await learner.json('/export')).evidence;
    const invalidGrade = await lastStudyEvent(writtenPath, { provider, answerQuizId: writtenQuiz.id, content: 'Return invalid fixture feedback.' });
    assert.equal(invalidGrade.type, 'error');
    assert.equal(invalidGrade.code, 'response_schema_invalid');
    const afterMalformedGrade = await learner.json('/sessions/' + writtenSession.id);
    assert.deepEqual(afterMalformedGrade.messages, beforeMalformedGrade.messages);
    assert.deepEqual(afterMalformedGrade.artifacts, beforeMalformedGrade.artifacts);
    assert.deepEqual((await learner.json('/export')).evidence, evidenceBeforeGrade);
    const graded = await lastStudyEvent(writtenPath, { provider, answerQuizId: writtenQuiz.id, content: 'Acceleration.' });
    assert.equal(graded.type, 'done', JSON.stringify(graded));
    assert.equal(graded.answeredQuiz.id, writtenQuiz.id);
    assert.equal(graded.answeredQuiz.state.done, true);
    assert.equal(graded.answeredQuiz.state.correct, true);
    assert.equal(graded.answeredQuiz.state.writtenAnswer, 'Acceleration.');
    assert.equal(graded.userMessage.content, 'Acceleration.');
    const reloadedWritten = await device.json('/sessions/' + writtenSession.id);
    assert.deepEqual(reloadedWritten.artifacts[0].state, graded.answeredQuiz.state);
    assert.equal((await learner.json('/workspace')).knowledge.some((item: { concept: string }) => item.concept === 'Unexpected model label'), false);
    const writtenEvidence = (await learner.json('/export')).evidence.find((item: { sourceId: string }) => item.sourceId === writtenQuiz.id);
    assert.equal(writtenEvidence.sourceType, 'quiz');
    assert.equal(writtenEvidence.misconception, null);
    await learner.json(writtenPath, 409, 'POST', { provider, answerQuizId: writtenQuiz.id, content: 'Acceleration.' });
    const writtenNext = await lastStudyEvent(writtenPath, { provider, continueQuizId: writtenQuiz.id, content: 'Next question' });
    assert.equal(writtenNext.type, 'done', JSON.stringify(writtenNext));
    assert.equal(writtenNext.session.id, writtenSession.id);
    assert.deepEqual(writtenNext.artifacts[0].component.options, []);

    const configuredSession = await learner.json('/sessions', 201, 'POST', { mode: 'quiz' });
    const configuredPath = '/sessions/' + configuredSession.id + '/messages';
    const settings = { difficulty: 'intermediate', questionType: 'multiple-choice', length: 3 };
    await learner.json(configuredPath, 400, 'POST', { provider, content: 'Configured motion quiz', quizOptions: { ...settings, length: 2 } });
    const first = await lastStudyEvent(configuredPath, {
      provider, content: 'Configured motion quiz', quizOptions: settings, materialIds: [material.id], sourceMode: 'materials',
    });
    assert.equal(first.type, 'done', JSON.stringify(first));
    assert.match(upstreamRequests.at(-1)!.body, /Acceleration is the slope of the velocity graph/);
    assert.doesNotMatch(JSON.stringify(first), /Answer key that should stay private|A private model answer/);
    const firstQuiz = first.artifacts[0];
    const exportedQuiz = (await learner.json('/export')).artifacts.find((item: { id: string }) => item.id === firstQuiz.id);
    assert.deepEqual(exportedQuiz.component, firstQuiz.component);
    assert.doesNotMatch(JSON.stringify(exportedQuiz), /A private model answer|correctIndex/);
    const runId = firstQuiz.state.quizRun.id;
    assert.deepEqual(firstQuiz.state.quizRun, { id: runId, number: 1, options: settings });
    assert.deepEqual(firstQuiz.state.quizScope, { sourceMode: 'materials', materialIds: [material.id] });
    assert.equal(firstQuiz.component.options.length, 3);
    await learner.json('/artifacts/' + firstQuiz.id + '/quiz-summary', 409);
    await learner.json(configuredPath, 400, 'POST', { provider, continueQuizId: firstQuiz.id, content: 'Next question', quizOptions: settings });
    await learner.json(configuredPath, 409, 'POST', { provider, continueQuizId: firstQuiz.id, content: 'Next question' });
    const firstResult = await learner.json('/artifacts/' + firstQuiz.id + '/quiz', 200, 'POST', { action: 'answer', answer: 0 });
    assert.equal(firstResult.artifact.state.quizOutcome, 'independent');
    const unrelatedMaterial = await learner.json('/materials', 201, 'POST', {
      name: 'Unrelated geometry notes.txt', mimeType: 'text/plain',
      content: 'A triangle has three sides.', sessionId: configuredSession.id,
    });
    const secondQuestion = await lastStudyEvent(configuredPath, { provider, continueQuizId: firstQuiz.id, content: 'Next question' });
    assert.equal(secondQuestion.type, 'done', JSON.stringify(secondQuestion));
    const secondQuiz = secondQuestion.artifacts[0];
    assert.match(upstreamRequests.at(-1)!.body, /Acceleration is the slope of the velocity graph/);
    assert.doesNotMatch(upstreamRequests.at(-1)!.body, /Unrelated geometry notes|A triangle has three sides/);
    assert.deepEqual(secondQuiz.state.quizScope, firstQuiz.state.quizScope);
    assert.deepEqual(secondQuiz.state.quizRun, { id: runId, number: 2, options: settings });
    assert.equal(secondQuestion.continuedQuiz.state.nextQuizId, secondQuiz.id);
    await learner.json(configuredPath, 409, 'POST', { provider, continueQuizId: firstQuiz.id, content: 'Next question' });
    await learner.json('/artifacts/' + secondQuiz.id + '/quiz', 200, 'POST', { action: 'hint' });
    const secondResult = await learner.json('/artifacts/' + secondQuiz.id + '/quiz', 200, 'POST', { action: 'answer', answer: 0 });
    assert.equal(secondResult.artifact.state.quizOutcome, 'supported');
    const third = await lastStudyEvent(configuredPath, { provider, continueQuizId: secondQuiz.id, content: 'Next question' });
    assert.equal(third.type, 'done', JSON.stringify(third));
    assert.match(upstreamRequests.at(-1)!.body, /Acceleration is the slope of the velocity graph/);
    const thirdQuiz = third.artifacts[0];
    await learner.json('/artifacts/' + thirdQuiz.id + '/quiz-summary', 409);
    const beforeReveal = (await learner.json('/export')).evidence.length;
    const revealed = await learner.json('/artifacts/' + thirdQuiz.id + '/quiz', 200, 'POST', { action: 'reveal' });
    assert.equal(revealed.artifact.state.quizOutcome, 'revealed');
    assert.equal((await learner.json('/export')).evidence.length, beforeReveal);
    await learner.json(configuredPath, 409, 'POST', { provider, continueQuizId: thirdQuiz.id, content: 'Next question' });
    await outsider.json('/artifacts/' + thirdQuiz.id + '/quiz-summary', 404);
    assert.deepEqual(await learner.json('/artifacts/' + thirdQuiz.id + '/quiz-summary'), {
      total: 3, independent: 1, supported: 1, partial: 0, incorrect: 0, revealed: 1, skipped: 0,
      strengths: ['Average acceleration'], review: ['Constant velocity', 'Braking'],
      nextStep: 'Review Constant velocity, then try a fresh question without hints.',
    });
    const loadedConfigured = await learner.json('/sessions/' + configuredSession.id);
    assert.equal(loadedConfigured.artifacts.length, 3);
    assert.equal(loadedConfigured.artifacts.find((item: { id: string }) => item.id === firstQuiz.id).state.nextQuizId, secondQuiz.id);

    const sourceSession = await learner.json('/sessions', 201, 'POST', { mode: 'quiz' });
    const sourcePath = '/sessions/' + sourceSession.id + '/messages';
    const sessionMaterial = await learner.json('/materials', 201, 'POST', {
      name: 'Motion practice.txt', mimeType: 'text/plain',
      content: 'Acceleration measures how fast velocity changes.', sessionId: sourceSession.id,
    });
    const sourceTurn = await lastStudyEvent(sourcePath, { provider, content: 'Create a multiple-choice quiz on motion.', sourceMode: 'materials' });
    assert.equal(sourceTurn.type, 'done', JSON.stringify(sourceTurn));
    const sourceQuiz = sourceTurn.artifacts[0];
    assert.deepEqual(sourceQuiz.state.quizScope, { sourceMode: 'materials', materialIds: [sessionMaterial.id] });
    const answeredSource = await learner.json('/artifacts/' + sourceQuiz.id + '/quiz', 200, 'POST', { action: 'answer', answer: 1 });
    assert.equal(answeredSource.artifact.state.done, true);
    assert.equal((await learner.request('/materials/' + sessionMaterial.id, 'DELETE')).status, 204);
    const requestsBeforeMissingSource = upstreamRequests.length;
    const missingSource = await learner.json(sourcePath, 422, 'POST', {
      provider, continueQuizId: sourceQuiz.id, content: 'Next question', materialIds: [unrelatedMaterial.id],
    });
    assert.match(missingSource.error, /original study materials are unavailable/);
    assert.equal(upstreamRequests.length, requestsBeforeMissingSource);

    const fill = await lastStudyEvent(configuredPath, { provider, content: 'Test acceleration',
      quizOptions: { difficulty: 'beginner', questionType: 'fill-in-the-blank', length: null } });
    assert.equal(fill.type, 'done', JSON.stringify(fill));
    const fillQuiz = fill.artifacts[0];
    assert.equal(fillQuiz.component.question, 'Velocity changes over ____.');
    assert.equal(fillQuiz.component.beforeBlank, undefined);
    assert.deepEqual(fillQuiz.component.options, []);
    for (const attempts of [1, 2, 3]) {
      const feedback = await lastStudyEvent(configuredPath, { provider, answerQuizId: fillQuiz.id, content: 'Speed changes.' });
      assert.equal(feedback.type, 'done', JSON.stringify(feedback));
      assert.equal(feedback.answeredQuiz.state.attempts, attempts);
      assert.equal(feedback.answeredQuiz.state.done, attempts === 3);
      assert.equal(feedback.answeredQuiz.state.quizOutcome, attempts === 3 ? 'partial' : undefined);
      if (attempts < 3) assert.doesNotMatch(feedback.assistantMessage.content, /change in velocity/);
    }
    const nextFill = await lastStudyEvent(configuredPath, { provider, continueQuizId: fillQuiz.id, content: 'Next question' });
    assert.equal(nextFill.type, 'done', JSON.stringify(nextFill));
    assert.equal(nextFill.artifacts[0].state.quizRun.number, 2);
    await learner.json('/artifacts/' + nextFill.artifacts[0].id + '/quiz-summary', 409);
    const beforeSkip = (await learner.json('/export')).evidence.length;
    const skip = await learner.json('/artifacts/' + nextFill.artifacts[0].id + '/quiz', 200, 'POST', { action: 'skip' });
    assert.equal(skip.artifact.state.quizOutcome, 'skipped');
    assert.equal(skip.artifact.state.feedback, 'Question skipped.');
    assert.equal((await learner.json('/export')).evidence.length, beforeSkip);

    const branchPath = '/sessions/' + writtenSession.id + '/branches';
    await outsider.json(branchPath, 404, 'POST', { messageId: graded.userMessage.id, operation: 'edit' });
    await learner.json(branchPath, 422, 'POST', { messageId: graded.assistantMessage.id, operation: 'edit' });
    const branched = await learner.json(branchPath, 201, 'POST', {
      messageId: graded.assistantMessage.id, operation: 'retry',
    });
    assert.equal(branched.prompt, 'Acceleration.');
    assert.equal(branched.session.parentSessionId, writtenSession.id);
    assert.equal(branched.session.branchSnapshot, true);
    const branchDetail = await learner.json('/sessions/' + branched.session.id);
    assert.deepEqual(branchDetail.messages.map((message: { role: string }) => message.role), ['user', 'assistant']);
    assert.equal(branchDetail.artifacts.length, 0);
    assert.equal((await learner.json('/sessions/' + writtenSession.id)).artifacts.length, 2);

    const temporary = await learner.json('/sessions', 201, 'POST', { title: 'Temporary lesson', mode: 'quiz', temporary: true });
    const beforeTemporary = (await learner.json('/export')).evidence.length;
    const temporaryTurn = await lastStudyEvent('/sessions/' + temporary.id + '/messages', {
      provider, content: 'Create a multiple-choice quiz on motion.',
    });
    assert.equal(temporaryTurn.type, 'done', JSON.stringify(temporaryTurn));
    const temporaryQuiz = temporaryTurn.artifacts.find((item: { component: { type: string } }) => item.component.type === 'quiz');
    assert.equal(temporaryTurn.session.temporary, true);
    assert.deepEqual(temporaryQuiz.component.options, ['2', '-2', '0']);
    const temporaryAnswer = await learner.json('/artifacts/' + temporaryQuiz.id + '/quiz', 200, 'POST', { action: 'answer', answer: 1 });
    assert.equal(temporaryAnswer.artifact.state.correct, true);
    assert.equal((await learner.json('/export')).evidence.length, beforeTemporary);

    // Replay a guided lesson through the existing quiz and turn endpoints.
    const guided = client();
    await guided.json('/auth/guest', 201, 'POST', {});
    const guidedProject = await guided.json('/projects', 201, 'POST', { title: 'Graph search' });
    const guidedSession = await guided.json('/sessions', 201, 'POST', { mode: 'adaptive', projectId: guidedProject.id });
    const graphNotes = await guided.json('/materials', 201, 'POST', {
      name: 'Graph search notes.txt', mimeType: 'text/plain', content: teachingSourceQuote, sessionId: guidedSession.id,
    });
    const extraGraphNotes = await guided.json('/materials', 201, 'POST', {
      name: 'Extra graph search notes.txt', mimeType: 'text/plain', content: teachingSourceQuote, sessionId: guidedSession.id,
    });
    const guidedPath = '/sessions/' + guidedSession.id + '/messages';
    async function guidedTurn(path: string, body: object, action?: string) {
      const response = await guided.request(path, 'POST', { provider, ...body });
      assert.equal(response.status, 200);
      const lines = (await response.text()).trim().split('\n');
      const event = JSON.parse(lines.at(-1)!);
      assert.equal(event.type, 'done', JSON.stringify(event));
      const envelope = JSON.parse(JSON.parse(upstreamRequests.at(-1)!.body).messages.at(-1).content);
      assert.equal(envelope.teachingAction?.kind, action);
      return { event, envelope };
    }
    const { event: calculation } = await guidedTurn(guidedPath, { content: forceCalculation }, 'lesson');
    assert.equal(calculation.assistantMessage.interactionIntent, 'worked_example');
    assert.match(calculation.assistantMessage.content, /6 N/);
    assert.equal(calculation.artifacts.length, 0);
    const { event: directFeedback } = await guidedTurn(guidedPath, { content: 'Review my answer: Each edge counts as one step.' });
    assert.equal(directFeedback.assistantMessage.interactionIntent, 'explain');
    assert.equal(directFeedback.artifacts.length, 0);
    const { event: lesson } = await guidedTurn(guidedPath, {
      content: 'Teach me to find shortest paths in unweighted graphs.', sourceMode: 'materials',
    }, 'adaptive_lesson');
    assert.equal(lesson.assistantMessage.activity, 'learning');
    assert.match(lesson.assistantMessage.content, /direct route from A to B takes one step/);
    assert.equal(lesson.artifacts.length, 1);
    const plan = lesson.artifacts[0];
    assert.deepEqual(plan.component, graphPlan);
    assert.equal(plan.state.adaptivePlan, true);

    const { event: continuation, envelope: firstPlanContext } = await guidedTurn(guidedPath, {
      content: 'Continue',
    }, 'lesson');
    assert.equal(continuation.artifacts.length, 0);
    assert.equal(firstPlanContext.studyPlan.title, graphPlan.title);
    assert.equal(firstPlanContext.studyPlan.currentStep.title, graphPlan.steps[0].title);
    assert.equal(firstPlanContext.studyPlan.completed, 0);

    await guided.json('/artifacts/' + plan.id, 200, 'PATCH', {
      state: { completed: [0] }, stateVersion: plan.stateVersion,
    });
    const { event: personalLesson, envelope: personalContext } = await guidedTurn(guidedPath, {
      mode: 'personal', content: 'Explain what an unweighted edge means.',
    });
    assert.equal(personalLesson.session.mode, 'personal');
    assert.equal(personalLesson.artifacts.length, 0);
    assert.equal(personalContext.studyPlan.currentStep.title, graphPlan.steps[1].title);
    assert.equal(personalContext.studyPlan.completed, 1);
    assert.equal(personalContext.studyPlan.total, graphPlan.steps.length);
    const persistedPlan = (await guided.json('/sessions/' + guidedSession.id)).artifacts
      .filter((artifact: { state: { adaptivePlan?: boolean } }) => artifact.state.adaptivePlan);
    assert.equal(persistedPlan.length, 1);
    assert.equal(persistedPlan[0].id, plan.id);

    const { event: flashcards, envelope: flashcardsContext } = await guidedTurn(guidedPath, {
      mode: 'flashcards', content: 'Make 2 flashcards for the current step.',
    });
    assert.equal(flashcards.session.mode, 'flashcards');
    assert.deepEqual(flashcardsContext.studyPlan, personalContext.studyPlan);
    assert.deepEqual(flashcards.artifacts.map((artifact: { component: { type: string } }) => artifact.component.type), ['flashcards']);

    const { event: diagnostic, envelope: practiceContext } = await guidedTurn(guidedPath, {
      mode: 'adaptive', content: 'Give me a practice question.', sourceMode: 'materials',
    }, 'diagnose');
    assert.deepEqual(practiceContext.studyPlan, personalContext.studyPlan);
    const diagnosticItem = diagnostic.artifacts[0];
    const skillId = diagnosticItem.state.adaptive.conceptId;
    assert.ok(skillId);
    assert.equal(diagnosticItem.state.adaptive.purpose, 'diagnostic');
    assert.equal(diagnosticItem.component.explanation, undefined);
    const requestsBeforeChatHint = upstreamRequests.length;
    const chatHint = await terminal(await guided.request(guidedPath, 'POST', { provider, content: 'Give me a hint.' }));
    assert.match(chatHint.assistantMessage.content, /controls on the active question/);
    assert.equal(upstreamRequests.length, requestsBeforeChatHint);
    assert.equal(chatHint.session.mode, 'adaptive');
    assert.deepEqual(new Set(diagnosticItem.state.quizScope.materialIds), new Set([graphNotes.id, extraGraphNotes.id]));
    assert.equal((await guided.request('/materials/' + extraGraphNotes.id, 'DELETE')).status, 204);
    const wrongAnswer = { answerQuizId: diagnosticItem.id, content: 'Use a stack and return the first path.' };
    const { event: firstMiss } = await guidedTurn(guidedPath, wrongAnswer);
    assert.match(firstMiss.assistantMessage.content, /Compare the lengths/);
    assert.doesNotMatch(JSON.stringify(firstMiss), /FIFO queue|adaptiveFeedback/);
    assert.equal(firstMiss.answeredQuiz.state.done, false);
    const { event: secondMiss } = await guidedTurn(guidedPath, wrongAnswer);
    assert.equal(secondMiss.answeredQuiz.state.done, true);
    assert.equal(secondMiss.answeredQuiz.state.quizOutcome, 'incorrect');
    const { event: worked, envelope: workedContext } = await guidedTurn(guidedPath, { content: 'Next question', continueQuizId: diagnosticItem.id }, 'worked_example');
    assert.match(workedContext.teachingAction.missedCriterion, /order/);
    assert.match(worked.assistantMessage.content, /Count the doors/);
    const practice = worked.artifacts[0];
    assert.deepEqual(practice.state.quizScope, { sourceMode: 'materials', materialIds: [graphNotes.id] });
    assert.equal(practice.state.adaptive.conceptId, skillId);
    assert.equal(practice.state.adaptive.purpose, 'practice');
    await guided.json('/artifacts/' + practice.id + '/quiz', 200, 'POST', { action: 'hint' });
    const correctAnswer = 'Use breadth-first search and expand one distance layer at a time.';
    const { event: supported } = await guidedTurn(guidedPath, { answerQuizId: practice.id, content: correctAnswer });
    assert.equal(supported.answeredQuiz.state.quizOutcome, 'supported');
    const { event: independent } = await guidedTurn(guidedPath, { content: 'Next question', continueQuizId: practice.id }, 'independent_practice');
    const independentItem = independent.artifacts[0];
    const { event: explanation } = await guidedTurn(guidedPath, { content: 'Explain what an unweighted edge means.' });
    assert.equal(explanation.artifacts.length, 0);
    const gradeRequest = { requestId: randomUUID(), answerQuizId: independentItem.id, content: correctAnswer };
    const { event: unaided } = await guidedTurn(guidedPath, gradeRequest);
    assert.equal(unaided.answeredQuiz.state.quizOutcome, 'independent');
    assert.deepEqual((await guidedTurn(guidedPath, gradeRequest)).event, unaided);
    const { event: transfer } = await guidedTurn(guidedPath, { content: 'Next question', continueQuizId: independentItem.id }, 'transfer');
    const transferItem = transfer.artifacts[0];
    assert.equal(transferItem.state.adaptive.conceptId, skillId);
    assert.equal(transferItem.state.adaptive.purpose, 'transfer');
    await guidedTurn(guidedPath, { answerQuizId: transferItem.id, content: correctAnswer });
    const strength = await guided.json('/knowledge/' + skillId + '/evidence');
    assert.equal(strength.knowledge.masteryStatus, 'provisional');
    assert.ok(Date.parse(strength.knowledge.verificationDueAt) > Date.now());
    assert.deepEqual(strength.evidence.map((item: { outcome: string }) => item.outcome).sort(),
      ['incorrect', 'independent', 'independent', 'supported']);
    const review = { content: 'Check my retention of graph search.', teachingReviewConceptId: skillId };
    await guided.json(guidedPath, 409, 'POST', { provider, ...review });
    await admin.query(`UPDATE ${schema}.concepts SET verification_due_at=now() - interval '1 minute' WHERE id=$1`, [skillId]);
    const reviewSession = await guided.json('/sessions', 201, 'POST', { mode: 'adaptive', projectId: guidedProject.id });
    await guided.json('/materials', 201, 'POST', {
      name: 'Unrelated notes.txt', mimeType: 'text/plain', content: 'An unrelated discussion topic.', projectId: guidedProject.id,
    });
    const reviewPath = '/sessions/' + reviewSession.id + '/messages';
    const { event: delayed, envelope: delayedContext } = await guidedTurn(reviewPath, review, 'delayed');
    assert.ok(delayedContext.recentQuizQuestions.includes(teachingQuestions.transfer));
    assert.deepEqual(delayed.artifacts[0].state.quizScope, { sourceMode: 'materials', materialIds: [graphNotes.id] });
    assert.equal(delayedContext.studyExcerpts.length, 1);
    assert.equal(delayedContext.studyExcerpts[0].excerpt, teachingSourceQuote);
    const delayedItem = delayed.artifacts[0];
    assert.equal(delayedItem.state.adaptive.purpose, 'delayed');
    await guidedTurn(reviewPath, { answerQuizId: delayedItem.id, content: correctAnswer });
    assert.equal((await guided.json('/knowledge/' + skillId + '/evidence')).knowledge.masteryStatus, 'verified');

    const defaultQuiz = await guided.json('/sessions', 201, 'POST', { mode: 'quiz' });
    const { event: adaptivePractice } = await guidedTurn('/sessions/' + defaultQuiz.id + '/messages',
      { content: 'Quiz me on graph search.' }, 'diagnose');
    assert.equal(adaptivePractice.artifacts[0].state.adaptive.purpose, 'diagnostic');

    const beforeMemoryOff = (await guided.json('/export')).evidence.length;
    const heldGradeBody = 'Hold this fixture: correct answer while memory is disabled.';
    const heldGrade = guidedTurn('/sessions/' + defaultQuiz.id + '/messages', {
      content: heldGradeBody, answerQuizId: adaptivePractice.artifacts[0].id,
    });
    await eventually(() => heldRequests.get(heldGradeBody), Boolean);
    await guided.json('/settings', 200, 'PATCH', { memoryEnabled: false });
    heldRequests.get(heldGradeBody)!();
    assert.equal((await heldGrade).event.answeredQuiz.state.quizOutcome, 'independent');
    assert.equal((await guided.json('/export')).evidence.length, beforeMemoryOff);
    await guided.json('/settings', 200, 'PATCH', { memoryEnabled: true });

    await admin.query(`UPDATE ${schema}.concepts SET verification_due_at=now() - interval '1 minute' WHERE id=$1`, [skillId]);
    assert.equal((await guided.request('/materials/' + graphNotes.id, 'DELETE')).status, 204);
    const missingReviewSources = await guided.json(reviewPath, 422, 'POST', { provider, ...review });
    assert.match(missingReviewSources.error, /original study materials are unavailable/i);
    const replacement = await guided.json('/materials', 201, 'POST', {
      name: 'Replacement graph notes.txt', mimeType: 'text/plain', content: teachingSourceQuote, sessionId: reviewSession.id,
    });
    const { event: laterCheck } = await guidedTurn(reviewPath, { ...review, materialIds: [replacement.id] }, 'delayed');
    assert.deepEqual(laterCheck.artifacts[0].state.quizScope, { sourceMode: 'materials', materialIds: [replacement.id] });
    assert.equal(laterCheck.artifacts[0].component.question, repeatRetention);
    const { event: lapse } = await guidedTurn(reviewPath, { ...wrongAnswer, answerQuizId: laterCheck.artifacts[0].id });
    assert.equal(lapse.answeredQuiz.state.done, true);
    const reopened = (await guided.json('/knowledge/' + skillId + '/evidence')).knowledge;
    assert.equal(reopened.masteryStatus, 'practicing');
    assert.equal(reopened.verificationDueAt, null);
    const { event: afterLapse } = await guidedTurn(reviewPath, { content: 'Next question', continueQuizId: laterCheck.artifacts[0].id }, 'hint');
    assert.equal(afterLapse.artifacts[0].state.adaptive.purpose, 'practice');

    const retryLearner = client();
    await retryLearner.json('/auth/guest', 201, 'POST', {});
    const clientSessionId = randomUUID();
    const createdSessions = await Promise.all(Array.from({ length: 6 }, () => retryLearner.request('/sessions', 'POST', { clientSessionId })));
    assert.deepEqual(createdSessions.map(response => response.status).sort(), [200, 200, 200, 200, 200, 201]);
    for (const response of createdSessions) assert.equal((await response.json()).id, clientSessionId);
    await outsider.json('/sessions', 409, 'POST', { clientSessionId });

    const attachment = { clientMaterialId: randomUUID(), sessionId: clientSessionId, name: 'retry.txt', mimeType: 'text/plain', content: 'Acceleration notes.' };
    assert.equal((await retryLearner.json('/materials', 201, 'POST', attachment)).id, attachment.clientMaterialId);
    const recoveredMaterial = await retryLearner.json('/materials', 200, 'POST', attachment);
    assert.equal(recoveredMaterial.id, attachment.clientMaterialId);
    await retryLearner.json('/materials', 409, 'POST', { ...attachment, name: 'different.txt' });
    await retryLearner.json('/materials', 409, 'POST', { ...attachment, content: 'Different source text.' });

    const sessionPath = '/sessions/' + clientSessionId;
    const messagePath = sessionPath + '/messages';
    const statusPath = (id: string) => sessionPath + '/turns/' + id;
    async function eventually<T>(read: () => T | Promise<T>, condition: (value: T) => boolean) {
      for (let attempts = 0; attempts < 120; attempts++) {
        const value = await read();
        if (condition(value)) return value;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.fail('Timed out waiting for the retry fixture.\n' + logs);
    }
    async function terminal(response: Response) {
      const body = await response.text();
      assert.equal(response.status, 200, body + '\n' + logs);
      return JSON.parse(body.trim().split('\n').at(-1)!);
    }

    const recover = { requestId: randomUUID(), provider, content: 'Hold this fixture: transport drop.', materialIds: [attachment.clientMaterialId] };
    const recoverStatus = statusPath(recover.requestId);
    const upstreamBeforeDrop = upstreamRequests.length;
    assert.deepEqual(await retryLearner.json(recoverStatus), { status: 'unknown' });
    const connection = await retryLearner.request(messagePath, 'POST', recover);
    const unblock = await eventually(() => heldRequests.get(recover.content), Boolean);
    assert.deepEqual(await retryLearner.json(recoverStatus), { status: 'in-progress' });
    await outsider.json(recoverStatus, 404);
    assert.equal((await outsider.request(recoverStatus, 'DELETE')).status, 404);
    await retryLearner.json(messagePath, 409, 'POST', recover);
    await retryLearner.json(messagePath, 409, 'POST', { ...recover, content: 'A different message.' });
    await connection.body?.cancel();
    unblock!();
    const saved = await eventually(() => retryLearner.json(recoverStatus), state => state.status === 'completed');
    const replayed = await terminal(await retryLearner.request(messagePath, 'POST', recover));
    assert.deepEqual(replayed, saved.result);
    const afterRecover = await retryLearner.json(sessionPath);
    assert.equal(afterRecover.messages.length, 2);
    assert.equal(afterRecover.materials.length, 1);
    assert.equal(afterRecover.artifacts.length, replayed.artifacts.length);
    assert.equal(upstreamRequests.length - upstreamBeforeDrop, 1);

    const outage = { requestId: randomUUID(), provider, content: 'Retry after a fixture outage.' };
    assert.equal((await terminal(await retryLearner.request(messagePath, 'POST', outage))).type, 'error');
    await admin.query(`INSERT INTO ${schema}.generation_locks(session_id,token,expires_at)
      SELECT session_id,attempt_id,now() - interval '1 second' FROM ${schema}.conversation_turns
      WHERE session_id=$1 AND request_id=$2`, [clientSessionId, outage.requestId]);
    assert.deepEqual(await retryLearner.json(statusPath(outage.requestId)), { status: 'interrupted' });
    assert.equal((await terminal(await retryLearner.request(messagePath, 'POST', outage))).type, 'done');
    assert.equal((await retryLearner.json(sessionPath)).messages.length, 4);

    const stop = { requestId: randomUUID(), provider, content: 'Hold this fixture: explicit stop.' };
    const running = await retryLearner.request(messagePath, 'POST', stop);
    const unblockStop = await eventually(() => heldRequests.get(stop.content), Boolean);
    assert.equal((await retryLearner.request(statusPath(stop.requestId), 'DELETE')).status, 204);
    assert.equal(await running.text(), '');
    unblockStop!();
    assert.deepEqual(await retryLearner.json(statusPath(stop.requestId)), { status: 'interrupted', stopped: true });
    await retryLearner.json(messagePath, 409, 'POST', stop);
    assert.equal((await retryLearner.json(sessionPath)).messages.length, 4);

    const stopBeforeSend = { requestId: randomUUID(), provider, content: 'A stopped fixture before send.' };
    const upstreamBeforeStop = upstreamRequests.length;
    assert.equal((await retryLearner.request(statusPath(stopBeforeSend.requestId), 'DELETE')).status, 204);
    await retryLearner.json(messagePath, 409, 'POST', stopBeforeSend);
    assert.equal(upstreamRequests.length, upstreamBeforeStop);

    const otherWorkerSession = await retryLearner.json('/sessions', 201, 'POST', { mode: 'personal' });
    const otherWorkerPath = '/sessions/' + otherWorkerSession.id;
    const stoppedRequestId = randomUUID();
    const stoppedAttempt = randomUUID();
    // Model an in-flight reply owned by another worker, which has not yet observed the stop.
    await admin.query(`INSERT INTO ${schema}.conversation_turns(session_id,request_id,request_hash,attempt_id)
      VALUES($1,$2,'fixture-hash',$3)`, [otherWorkerSession.id, stoppedRequestId, stoppedAttempt]);
    await admin.query(`INSERT INTO ${schema}.generation_locks(session_id,token,expires_at)
      VALUES($1,$2,now() + interval '1 minute')`, [otherWorkerSession.id, stoppedAttempt]);
    const otherWorkerStatus = otherWorkerPath + '/turns/' + stoppedRequestId;
    assert.deepEqual(await retryLearner.json(otherWorkerStatus), { status: 'in-progress' });
    assert.equal((await retryLearner.request(otherWorkerStatus, 'DELETE')).status, 204);
    assert.deepEqual(await retryLearner.json(otherWorkerStatus), { status: 'interrupted', stopped: true });
    const replacementReply = await terminal(await retryLearner.request(otherWorkerPath + '/messages', 'POST', {
      requestId: randomUUID(), provider, content: 'Explain the rate of change of velocity.',
    }));
    assert.equal(replacementReply.type, 'done', JSON.stringify(replacementReply));

    const marker = 'END_OF_LEARNER_REQUEST_速度';
    const longPrompt = 'Explain the question at the end. ' + 'a'.repeat(7_300) + ' What does acceleration measure? ' + marker;
    const longReply = await terminal(await retryLearner.request(messagePath, 'POST', { provider, content: longPrompt }));
    assert.equal(longReply.type, 'done', JSON.stringify(longReply));
    const longEnvelope = JSON.parse(JSON.parse(upstreamRequests.at(-1)!.body).messages.at(-1).content);
    assert.equal(longEnvelope.learnerRequest, longPrompt);
    assert.ok(longEnvelope.learnerRequest.endsWith(marker));
    assert.equal(longReply.userMessage.content, longPrompt);

    const beforeValidation = upstreamRequests.length;
    const tooManyCharacters = await retryLearner.json(messagePath, 422, 'POST', { provider, content: 'x'.repeat(learnerMessageLimit + 1) });
    assert.equal(tooManyCharacters.code, 'context_too_large');
    assert.equal(tooManyCharacters.details.maxCharacters, learnerMessageLimit);
    const tooManyTokens = await retryLearner.json(messagePath, 422, 'POST', { provider, content: '界'.repeat(6_000) });
    assert.equal(tooManyTokens.code, 'context_too_large');
    assert.equal(tooManyTokens.details.contextWindowTokens, 16_384);
    assert.ok(tooManyTokens.details.outputTokens > 0);
    assert.equal(upstreamRequests.length, beforeValidation);

    const beforeInvalidReplies = await retryLearner.json(sessionPath);
    const beforeInvalidEvidence = (await retryLearner.json('/export')).evidence;
    const incomplete = { requestId: randomUUID(), provider, content: 'Explain the interrupted reply fixture.' };
    const malformed = { requestId: randomUUID(), provider, content: 'Explain the malformed reply fixture.' };
    for (const [fixture, code] of [[incomplete, 'provider_incomplete'], [malformed, 'response_schema_invalid']] as const) {
      const response = await retryLearner.request(messagePath, 'POST', fixture);
      assert.equal(response.status, 200);
      const result = (await response.text()).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
      assert.ok(result.some(event => event.type === 'delta' && event.text.includes('Preview from an unfinished answer.')));
      assert.deepEqual(result.filter(event => event.type !== 'delta').map(event => ({ type: event.type, code: event.code })), [{ type: 'error', code }]);
      assert.deepEqual(await retryLearner.json(statusPath(fixture.requestId)), { status: 'interrupted' });
    }
    const afterInvalidReplies = await retryLearner.json(sessionPath);
    assert.deepEqual(afterInvalidReplies.messages, beforeInvalidReplies.messages);
    assert.deepEqual(afterInvalidReplies.artifacts, beforeInvalidReplies.artifacts);
    assert.deepEqual((await retryLearner.json('/export')).evidence, beforeInvalidEvidence);

    const beforeIncompleteRetry = upstreamRequests.length;
    const retried = await terminal(await retryLearner.request(messagePath, 'POST', incomplete));
    assert.equal(retried.type, 'done', JSON.stringify(retried));
    assert.deepEqual(await terminal(await retryLearner.request(messagePath, 'POST', incomplete)), retried);
    const afterRetry = await retryLearner.json(sessionPath);
    assert.equal(afterRetry.messages.length, beforeInvalidReplies.messages.length + 2);
    assert.equal(afterRetry.artifacts.length, beforeInvalidReplies.artifacts.length + retried.artifacts.length);
    assert.equal(upstreamRequests.length, beforeIncompleteRetry + 1);
    assert.deepEqual((await retryLearner.json('/export')).evidence, beforeInvalidEvidence);

    assert.equal((await device.request('/account', 'DELETE')).status, 204);
    assert.equal((await learner.request('/sessions/' + workspaceSession.id)).status, 401);
    assert.equal((await outsider.json('/workspace')).sessions.length, 0);
    const stopping = once(child, 'exit');
    child.kill('SIGTERM');
    child.kill('SIGINT');
    assert.deepEqual(await stopping, [0, null], logs);
    assert.doesNotMatch(logs, /Called end on pool more than once/);
  } finally {
    for (const release of heldRequests.values()) release();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await once(child, 'exit');
    }
    await close(upstream.server);
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  }
});
