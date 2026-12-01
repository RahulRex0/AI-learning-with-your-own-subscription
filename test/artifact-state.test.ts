import assert from 'node:assert/strict';
import test from 'node:test';
import type { Artifact } from '../src/api.js';
import { ArtifactStateQueue, type saveArtifactState } from '../src/artifact-state.js';
import { deferred } from './fixtures/deferred.js';

const id = 'roadmap';
function snapshot(stateVersion: number, state: Artifact['state'] = {}): Artifact {
  return {
    id, stateVersion, state, sessionId: 'session', messageId: 'message', updatedAt: '2026-01-01',
    component: { type: 'roadmap', title: 'Plan', steps: [
      { title: 'Step 1', description: 'Read the source' },
      { title: 'Step 2', description: 'Summarize the source' },
    ] },
  };
}

type Patch = Parameters<typeof saveArtifactState>[1];
type Reply = Awaited<ReturnType<typeof saveArtifactState>>;

function fixture(initial = snapshot(0)) {
  const requests: { patch: Patch; resolve: (result: Reply) => void; reject: (error: Error) => void }[] = [];
  let waiting = deferred();
  const queue = new ArtifactStateQueue((_id, patch) => {
    const result = deferred<Reply>();
    requests.push({ patch, ...result });
    waiting.resolve();
    waiting = deferred();
    return result.promise;
  }, () => {});
  queue.observe(initial);
  async function request(index: number) {
    while (!requests[index]) await waiting.promise;
    return requests[index];
  }
  return { queue, requests, request };
}

test('serializes rapid updates while replaying optimistic completion, undo, and reset in order', { timeout: 5_000 }, async () => {
  const { queue, requests, request } = fixture();
  queue.enqueue(id, 0, { type: 'roadmap-step', index: 0, completed: true });
  queue.enqueue(id, 0, { type: 'roadmap-step', index: 1, completed: true });
  queue.enqueue(id, 0, { type: 'roadmap-step', index: 0, completed: false });
  queue.enqueue(id, 0, { type: 'set', values: { completed: [] } });
  assert.equal(requests.length, 1);
  assert.deepEqual(queue.displayed(id)?.state.completed, []);

  const expected = [[0], [0, 1], [1], []];
  for (const [index, completed] of expected.entries()) {
    const current = await request(index);
    assert.deepEqual(current.patch, { stateVersion: index, revision: 0, state: { completed } });
    current.resolve({ status: 'saved', artifact: snapshot(index + 1, { completed }) });
    assert.deepEqual(queue.displayed(id)?.state.completed, []);
  }
  await queue.finish(id);
  assert.equal(queue.displayed(id)?.stateVersion, 4);
  assert.deepEqual(queue.displayed(id)?.state.completed, []);
});

test('rebases a tab conflict and ignores older responses and snapshots', { timeout: 5_000 }, async () => {
  const { queue, request } = fixture();
  queue.enqueue(id, 0, { type: 'roadmap-step', index: 0, completed: true });
  const delayed = await request(0);
  delayed.resolve({ status: 'conflict', artifact: snapshot(2, { completed: [1], expanded: 1 }) });
  const retry = await request(1);
  assert.deepEqual(retry.patch, { revision: 0, stateVersion: 2, state: { completed: [1, 0] } });
  queue.observe(snapshot(4, { completed: [1, 0], expanded: 0 }));
  queue.observe(snapshot(1, { completed: [], expanded: 1 }));
  retry.resolve({ status: 'saved', artifact: snapshot(3, { completed: [1, 0], expanded: 1 }) });
  await queue.finish(id);
  assert.equal(queue.displayed(id)?.stateVersion, 4);
  assert.deepEqual(queue.displayed(id)?.state, { completed: [1, 0], expanded: 0 });
});

test('keeps unsaved answers available for recovery and uses the newest edit', { timeout: 5_000 }, async () => {
  const { queue, request } = fixture();
  queue.enqueue(id, 0, { type: 'set', values: { draft: 'first draft' } });
  const first = await request(0);
  first.reject(new Error('connection interrupted'));
  await assert.rejects(queue.finish(id), /have not been saved/u);
  assert.equal(queue.issue(id)?.retryable, true);
  queue.enqueue(id, 0, { type: 'set', values: { draft: 'edited answer' } });
  assert.equal(queue.displayed(id)?.state.draft, 'edited answer');
  queue.recover(id);
  const recovery = await request(1);
  assert.deepEqual(recovery.patch.state, { draft: 'first draft' });
  recovery.resolve({ status: 'saved', artifact: snapshot(1, { draft: 'first draft' }) });
  const edit = await request(2);
  assert.deepEqual(edit.patch.state, { draft: 'edited answer' });
  edit.resolve({ status: 'saved', artifact: snapshot(2, { draft: 'edited answer' }) });
  await queue.finish(id);
  assert.equal(queue.issue(id), undefined);
  assert.equal(queue.displayed(id)?.state.draft, 'edited answer');
});

test('limits conflicts and never replays actions addressed to older content', { timeout: 5_000 }, async () => {
  const { queue, requests, request } = fixture();
  queue.enqueue(id, 0, { type: 'roadmap-step', index: 0, completed: true });
  for (let index = 0; index < 3; index++) {
    const current = await request(index);
    current.resolve({ status: 'conflict', artifact: snapshot(index + 1, { completed: [] }) });
  }
  await assert.rejects(queue.finish(id), /have not been saved/u);
  assert.equal(requests.length, 3);

  const changed = snapshot(4, { contentRevision: 1, completed: [1] });
  queue.recover(id);
  const recovery = await request(3);
  recovery.resolve({ status: 'conflict', artifact: changed });
  await queue.finish(id);
  assert.equal(queue.issue(id)?.retryable, false);
  assert.match(queue.issue(id)?.message ?? '', /edited in another tab/u);
  assert.equal(queue.displayed(id), changed);
  assert.equal(requests.length, 4);
});

test('changes one simulation input and handles a committed write whose response was lost', { timeout: 5_000 }, async () => {
  const { queue, requests, request } = fixture(snapshot(0, { parameters: { speed: 10, angle: 45 } }));
  queue.enqueue(id, 0, { type: 'simulation-parameter', id: 'speed', value: 12 });
  const first = await request(0);
  first.reject(new Error('response lost after commit'));
  await assert.rejects(queue.finish(id), /have not been saved/u);

  queue.recover(id);
  const retry = await request(1);
  retry.resolve({ status: 'conflict', artifact: snapshot(2, { parameters: { speed: 12, angle: 66 } }) });
  await queue.finish(id);
  assert.equal(requests.length, 2);
  assert.deepEqual(queue.displayed(id)?.state.parameters, { speed: 12, angle: 66 });
  assert.equal(queue.issue(id), undefined);
});

test('drops an obsolete draft save when another tab has finished grading the quiz', { timeout: 5_000 }, async () => {
  const { queue, requests, request } = fixture();
  queue.enqueue(id, 0, { type: 'set', values: { draft: 'ungraded answer' } });
  const pending = await request(0);
  pending.resolve({ status: 'conflict', artifact: snapshot(1, { done: true, writtenAnswer: 'graded answer' }) });
  await queue.finish(id);
  assert.equal(requests.length, 1);
  assert.deepEqual(queue.displayed(id)?.state, { done: true, writtenAnswer: 'graded answer' });
});
