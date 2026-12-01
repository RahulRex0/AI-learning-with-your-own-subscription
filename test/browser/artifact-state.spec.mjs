import { expect, test } from '@playwright/test';

const artifactPatch = /\/api\/artifacts\/[^/]+$/u;
const openRoadmap = page => page.getByRole('button', { name: /State checks roadmap/u }).click();
const roadmap = page => page.getByRole('region', { name: 'Roadmap' });
const progress = page => roadmap(page).getByRole('progressbar');
const complete = page => roadmap(page).getByRole('button', { name: 'Mark complete', exact: true });
const undo = page => roadmap(page).getByRole('button', { name: 'Mark incomplete', exact: true });

async function setup(page) {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Settings', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Plan', exact: true }).click();
  await page.getByRole('textbox', { name: 'Message your tutor' }).fill('Create a roadmap for artifact state checks.');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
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
  await setup(page);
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
