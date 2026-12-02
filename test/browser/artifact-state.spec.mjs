import { expect, test } from '@playwright/test';

const artifactPatch = /\/api\/artifacts\/[^/]+$/u;
const turnRequest = /\/api\/sessions\/[^/]+\/messages$/u;
const turnStatus = /\/api\/sessions\/[^/]+\/turns\/[^/]+$/u;
const roadmapPrompt = 'Create a roadmap for artifact state checks.';
const button = (page, name) => page.getByRole('button', { name, exact: true });
const editor = page => page.getByRole('textbox', { name: 'Message your tutor' });
const openRoadmap = page => page.getByRole('button', { name: /State checks roadmap/u }).click();
const roadmap = page => page.getByRole('region', { name: 'Roadmap' });
const progress = page => roadmap(page).getByRole('progressbar');
const complete = page => roadmap(page).getByRole('button', { name: 'Mark complete', exact: true });
const undo = page => roadmap(page).getByRole('button', { name: 'Mark incomplete', exact: true });

async function setup(page, afterSend) {
  await page.goto('/');
  await expect(button(page, 'Settings')).toBeEnabled();
  await button(page, 'Plan').click();
  await editor(page).fill(roadmapPrompt);
  await button(page, 'Send message').click();
  await afterSend?.();
  await expect(progress(page)).toHaveAttribute('aria-valuenow', '0');
}

function completedResponse(page, completed) {
  return page.waitForResponse(response => artifactPatch.test(response.url()) && response.ok() &&
    response.request().method() === 'PATCH' &&
    JSON.stringify(response.request().postDataJSON().state.completed) === JSON.stringify(completed));
}

test.beforeEach(async ({ page, baseURL }) => {
  await page.context().route('**/*', route => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
  const guest = await page.request.post('/api/auth/guest', { headers: { origin: baseURL }, data: {} });
  expect(guest.status()).toBe(201);
});

test('rapid roadmap changes stay visible, can recover a failed save, and survive reload and undo', async ({ page }) => {
  const releaseFirstTurn = Promise.withResolvers();
  const releaseStop = Promise.withResolvers();
  const turns = [];
  const stops = [];
  let heldTurnPath;
  let stopped = false;
  await page.route(turnRequest, async route => {
    if (route.request().method() !== 'POST') return route.continue();
    turns.push(route.request().postDataJSON());
    if (turns.length !== 1) return route.continue();
    heldTurnPath = new URL(route.request().url()).pathname.replace(/\/messages$/u, '/turns/' + turns[0].requestId);
    await releaseFirstTurn.promise;
    await route.abort('aborted').catch(() => undefined);
  });
  await page.route(turnStatus, async route => {
    if (new URL(route.request().url()).pathname !== heldTurnPath) return route.continue();
    // The intercepted send never reaches the server. Keep its cancellation in the browser fixture too.
    if (route.request().method() === 'DELETE') {
      stops.push(route.request().url());
      await releaseStop.promise;
      stopped = true;
      return route.fulfill({ status: 204 });
    }
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: stopped ? { status: 'interrupted', stopped: true } : { status: 'in-progress' } });
    }
    await route.continue();
  });
  await setup(page, async () => {
    try {
      await expect.poll(() => turns.length).toBe(1);
      await expect(page.getByRole('status').filter({ hasText: 'Preparing your study plan…' })).toBeVisible();
      await expect(page.locator('.thread').getByText(roadmapPrompt, { exact: true })).toHaveCount(1);
      await expect(editor(page)).toHaveCount(0);
      const stop = button(page, 'Stop response');
      await expect(stop).toHaveCount(1);
      await stop.click();
      await expect(page.getByRole('status').filter({ hasText: 'Stopping the reply…' })).toBeVisible();
      await expect(editor(page)).toHaveCount(0);
      await expect.poll(() => stops.length).toBe(1);
      expect(stops[0]).toMatch('/turns/' + turns[0].requestId);
    } finally {
      releaseFirstTurn.resolve();
      releaseStop.resolve();
    }
    await expect(page.getByRole('status').filter({ hasText: 'Stopped the reply. Your draft is ready to send.' })).toBeVisible();
    await expect(editor(page)).toHaveValue(roadmapPrompt);
    await expect(button(page, 'Stop response')).toHaveCount(0);
    await button(page, 'Send message').click();
  });
  expect(turns).toHaveLength(2);
  expect(turns[1].requestId).not.toBe(turns[0].requestId);
  await expect(editor(page)).toHaveValue('');
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  const requests = [];
  let failSecondCompletion = true;
  await page.route(artifactPatch, async route => {
    const patch = route.request().postDataJSON();
    requests.push(patch);
    if (requests.length === 1) {
      arrived.resolve();
      await release.promise;
    }
    if (patch.state.completed?.length === 2 && failSecondCompletion) {
      failSecondCompletion = false;
      return route.fulfill({ status: 503, json: { error: 'Fixture interruption' } });
    }
    return route.continue();
  });
  try {
    await complete(page).click();
    await arrived.promise;
    await roadmap(page).getByRole('button', { name: /Summarize the source/u }).click();
    await complete(page).click();
    await expect(progress(page)).toHaveAttribute('aria-valuenow', '2');
    expect(requests).toHaveLength(1);
  } finally {
    release.resolve();
  }

  await expect(roadmap(page).getByRole('alert')).toHaveText(/have not been saved/u);
  await expect(progress(page)).toHaveAttribute('aria-valuenow', '2');
  const recovery = completedResponse(page, [0, 1]);
  await roadmap(page).getByRole('button', { name: 'Retry saving changes' }).click();
  await recovery;
  await expect(roadmap(page).getByRole('alert')).toHaveCount(0);
  expect(requests.map(patch => patch.stateVersion)).toEqual([0, 1, 2, 2]);

  await page.reload();
  await openRoadmap(page);
  await expect(progress(page)).toHaveAttribute('aria-valuenow', '2');
  const undoSaved = completedResponse(page, [0]);
  await undo(page).click();
  await undoSaved;
  await page.reload();
  await openRoadmap(page);
  await expect(progress(page)).toHaveAttribute('aria-valuenow', '1');
});

test('a delayed completion rebases on another tab’s newer completion', async ({ page, context }) => {
  await setup(page);
  const other = await context.newPage();
  await other.goto(page.url());
  await openRoadmap(other);
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  let delayed = false;
  let rebased;
  await page.route(artifactPatch, async route => {
    if (!delayed) {
      delayed = true;
      arrived.resolve();
      await release.promise;
    }
    return route.continue();
  });
  try {
    await complete(page).click();
    await arrived.promise;
    await roadmap(other).getByRole('button', { name: /Summarize the source/u }).click();
    const otherSaved = completedResponse(other, [1]);
    await complete(other).click();
    await otherSaved;
    rebased = completedResponse(page, [1, 0]);
  } finally {
    release.resolve();
  }
  await rebased;
  await expect(progress(page)).toHaveAttribute('aria-valuenow', '2');
  await page.reload();
  await openRoadmap(page);
  await expect(progress(page)).toHaveAttribute('aria-valuenow', '2');
});
