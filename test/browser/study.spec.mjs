import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

const editor = page => page.getByRole('textbox', { name: 'Message your tutor' });
const button = (within, name) => within.getByRole('button', { name, exact: true });
const currentSession = page => new URL(page.url()).searchParams.get('session');
const fixtureReply = 'The fixture tutor answered your question.';
const isTurn = /\/api\/sessions\/[^/]+\/messages$/u;
const isRecovery = /\/api\/sessions\/[^/]+\/turns\/[^/]+$/u;
const isWorkspace = /\/api\/workspace(?:\?.*)?$/u;

async function openStudy(page, path = '/') {
  await page.goto(path);
  await expect(button(page, 'Settings')).toBeEnabled();
}

async function submit(page, text) {
  await editor(page).fill(text);
  await button(page, 'Send message').click();
}

async function sessionDetail(page) {
  const id = currentSession(page);
  expect(id).toBeTruthy();
  const response = await page.request.get('/api/sessions/' + id);
  expect(response.ok()).toBe(true);
  return response.json();
}

test.beforeEach(async ({ page, baseURL }) => {
  // Block outbound browser traffic. The real API also runs with only the loopback fixture provider.
  await page.context().route('**/*', route => new URL(route.request().url()).origin === baseURL ? route.continue() : route.abort());
  const guest = await page.request.post('/api/auth/guest', { headers: { origin: baseURL }, data: {} });
  expect(guest.status()).toBe(201);
});

test('AI providers shows ChatGPT plan on a local install without a configured key', async ({ page }) => {
  await openStudy(page);
  await button(page, 'Settings').click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await button(settings, 'AI providers').click();
  await expect(button(settings, 'Continue with ChatGPT')).toBeVisible();
  const providers = settings.getByRole('combobox', { name: 'Provider' });
  await expect(providers.getByRole('option', { name: 'ChatGPT plan', exact: true })).toHaveCount(1);
  await providers.selectOption('chatgpt');
  await expect(settings.getByRole('combobox', { name: 'Model' })).toBeDisabled();
  await expect(button(settings, 'Save model preference')).toBeDisabled();
});

test('the signed-out workspace can be opened as a guest, claimed, and opened again by signing in', async ({ page }) => {
  await page.context().clearCookies();
  await page.addInitScript(() => { window.open = () => null; });
  // The server integration tests exercise the real OAuth attempt and browser binding.
  let pendingChatGPT = false;
  let linkingChatGPT = false;
  let linkedChatGPT = false;
  const studyApprovals = [];
  await page.route(isWorkspace, async route => {
    if (!linkedChatGPT) return route.fallback();
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const workspace = await response.json();
    workspace.user.chatgptLinked = true;
    return route.fulfill({ response, json: workspace });
  });
  await page.route(/\/api\/auth\/chatgpt(?:\/[^/]+)?$/u, route => {
    switch (new URL(route.request().url()).pathname.split('/').at(-1)) {
      case 'chatgpt': return route.fulfill({ json: { available: true } });
      case 'status': return route.fulfill({ json: linkingChatGPT
        ? { pending: false, ready: true, linking: true }
        : { pending: pendingChatGPT, ready: false } });
      case 'start': {
        const attempt = route.request().postDataJSON();
        linkingChatGPT = attempt?.link === true;
        pendingChatGPT = !linkingChatGPT;
        if (!linkingChatGPT) studyApprovals.push(attempt?.approveStudyContext);
        return route.fulfill({ json: { authorizationUrl: 'https://auth.openai.com/api/accounts/authorize' } });
      }
      case 'finish':
        if (route.request().postDataJSON()?.transfer !== true) {
          return route.fulfill({ status: 409, json: { code: 'chatgpt_empty_workspace', error: 'Confirm the move.' } });
        }
        linkedChatGPT = true;
        linkingChatGPT = false;
        return route.fulfill({ status: 204 });
      case 'cancel':
        pendingChatGPT = false;
        linkingChatGPT = false;
        return route.fulfill({ status: 204 });
      default: return route.abort();
    }
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Sign in to Study AI' })).toBeVisible();
  const chatgpt = button(page, 'Continue with ChatGPT');
  const studyApproval = page.getByRole('checkbox', { name: 'Allow ChatGPT study requests' });
  await expect(studyApproval).toBeChecked();
  await chatgpt.click();
  const signInLink = page.getByRole('link', { name: 'Open ChatGPT sign-in' });
  await expect(signInLink).toHaveAttribute('href', /^https:\/\/auth\.openai\.com\//);
  await expect(button(page, 'Sign in')).toBeDisabled();
  await button(page, 'Cancel sign-in').click();
  await expect(signInLink).toHaveCount(0);
  await expect(chatgpt).toBeEnabled();
  await expect(button(page, 'Sign in')).toBeEnabled();
  expect(studyApprovals).toEqual([true]);
  await studyApproval.uncheck();
  await chatgpt.click();
  await expect(signInLink).toBeVisible();
  expect(studyApprovals).toEqual([true, undefined]);
  await button(page, 'Cancel sign-in').click();
  await expect(chatgpt).toBeEnabled();
  expect((await page.context().cookies()).some(cookie => cookie.name === 'study_session')).toBe(false);
  await button(page, 'Continue as guest').click();
  await expect(button(page, 'Settings')).toBeEnabled();
  await page.getByRole('button', { name: /Guest learner/ }).click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  const email = `learner-${randomUUID()}@example.test`;
  const password = 'ordinary fixture password';
  await settings.getByLabel('Name', { exact: true }).fill('Browser learner');
  await settings.getByLabel('Email').fill(email);
  await settings.getByLabel('Password').fill(password);
  await button(settings, 'Create account').click();
  const linkChatGPT = button(settings, 'Link ChatGPT sign-in');
  await expect(linkChatGPT).toBeVisible();
  await expect(settings.getByRole('checkbox', { name: 'Allow ChatGPT study requests' })).toHaveCount(0);
  await linkChatGPT.click();
  const move = button(settings, 'Move ChatGPT sign-in');
  await expect(move).toBeVisible();
  expect(linkedChatGPT).toBe(false);
  await move.click();
  await expect(settings.getByText('ChatGPT sign-in linked', { exact: true })).toBeVisible();
  await button(settings, 'Sign out').click();
  await expect(page.getByRole('heading', { name: 'Sign in to Study AI' })).toBeVisible();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await button(page, 'Sign in').click();
  await expect(page.getByRole('button', { name: /Browser learner/ })).toBeEnabled();
});

test('mobile composer waits for the workspace, restores a draft, and can send it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let allowWorkspace;
  const ready = new Promise(resolve => { allowWorkspace = resolve; });
  await page.route(isWorkspace, async route => {
    await ready;
    await route.continue();
  });
  await page.goto('/');
  try {
    await expect(editor(page)).toBeDisabled();
    await expect(button(page, 'Attach')).toBeDisabled();
  } finally {
    allowWorkspace();
  }
  await expect(editor(page)).toBeEnabled();
  await expect(button(page, 'Attach')).toBeEnabled();
  const navigation = button(page, 'Open navigation');
  await navigation.click();
  await button(page, 'Settings').click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await expect(settings).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
  await expect(navigation).toBeFocused();
  await editor(page).fill('An unsent study draft');
  await page.reload();
  await expect(editor(page)).toHaveValue('An unsent study draft');
  const send = button(page, 'Send message');
  const rect = await send.boundingBox();
  expect(rect?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect(rect ? rect.x + rect.width : Infinity).toBeLessThanOrEqual(390);
  await send.click();
  await expect(page.getByText(fixtureReply, { exact: true })).toBeVisible();
});

test('a project keeps its session and attachment, the library previews it, and appearance survives reload', async ({ page }) => {
  await openStudy(page);
  await button(page, 'Settings').click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  await settings.getByLabel('Appearance').selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await button(settings, 'Close dialog').click();

  await button(page, 'Create project').click();
  const project = page.getByRole('dialog');
  await project.getByRole('textbox', { name: 'Project name' }).fill('Browser study project');
  await button(project, 'Create project').click();
  await expect(page.getByRole('heading', { name: 'Browser study project' })).toBeVisible();
  await button(page, 'New session').click();
  const filename = 'project-notes.txt';
  const excerpt = 'A Python list is an ordered collection.';
  await page.locator('input[type=file]').setInputFiles({ name: filename, mimeType: 'text/plain', buffer: Buffer.from(excerpt) });
  await submit(page, 'Summarize the project notes.');
  await expect(page.getByText(fixtureReply, { exact: true })).toBeVisible();
  const id = currentSession(page);
  const detail = await sessionDetail(page);
  expect(detail.session.projectId).toBeTruthy();
  expect(detail.materials).toHaveLength(1);
  expect(detail.materials[0]).toMatchObject({ name: filename, sessionId: id, projectId: detail.session.projectId });

  await openStudy(page, '/?session=' + id);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByText(fixtureReply, { exact: true })).toBeVisible();
  expect((await sessionDetail(page)).session.projectId).toBe(detail.session.projectId);

  await button(page, 'Manage session').click();
  const manageSession = page.getByRole('dialog', { name: 'Manage session' });
  const sessionName = manageSession.getByRole('textbox', { name: 'Session name' });
  const maxTitle = 'Project notes '.padEnd(120, '0123456789');
  await sessionName.fill(maxTitle);
  await page.keyboard.insertText('!');
  await expect(sessionName).toHaveValue(maxTitle);
  await manageSession.getByRole('checkbox', { name: 'Archive this session' }).check();
  await button(manageSession, 'Save changes').click();
  await expect(manageSession).toBeHidden();
  await button(page, 'Study library').click();
  await page.getByRole('button', { name: /project-notes\.txt/u }).click();
  await expect(page.getByRole('region', { name: 'Study material' }).getByText(excerpt)).toBeVisible();
  await button(page, 'Start a new session').click();
  await expect(editor(page)).toHaveValue(`Help me study ${filename}.`);
  expect(currentSession(page)).toBeNull();
  await expect(page.getByRole('checkbox', { name: 'Materials only' })).toBeChecked();
  await expect(button(page, 'Remove ' + filename)).toBeVisible();
  const reply = page.waitForResponse(response => response.request().method() === 'POST' && isTurn.test(response.url()));
  await button(page, 'Send message').click();
  const response = await reply;
  expect(response.status()).toBe(200);
  expect(response.request().postDataJSON()).toMatchObject({ sourceMode: 'materials', materialIds: [detail.materials[0].id] });
  await expect(editor(page)).toHaveValue('');
  const resumed = await sessionDetail(page);
  expect(resumed.session.id).not.toBe(id);
  expect(resumed.session).toMatchObject({ archived: false, projectId: detail.session.projectId });
  expect(resumed.messages[0].content).toBe(`Help me study ${filename}.`);
  const original = await page.request.get('/api/sessions/' + id);
  expect((await original.json()).session).toMatchObject({ archived: true, title: maxTitle });

  await openStudy(page, '/?session=' + id);
  const sessionSettings = button(page, 'Session settings');
  await expect(sessionSettings).toBeVisible();
  await sessionSettings.focus();
  await page.keyboard.press('Enter');
  await manageSession.getByRole('checkbox', { name: 'Archive this session' }).uncheck();
  await button(manageSession, 'Save changes').click();
  await expect(manageSession).toBeHidden();
  await expect(button(page, 'Manage session')).toBeFocused();
  await expect(editor(page)).toBeVisible();
});

test('studying from a note saves edited fields before opening the new draft', async ({ page }) => {
  const userId = randomUUID();
  let note = { id: randomUUID(), title: 'Original study note', content: 'Original note text.', updatedAt: new Date().toISOString() };
  const latest = { title: 'Updated study note', content: 'Updated note text.' };
  const releaseSave = Promise.withResolvers();
  let editedFields;
  await page.route(isWorkspace, route => route.fulfill({ json: {
    user: { id: userId, name: 'Study learner', email: null, isGuest: true },
    settings: { appearance: 'system', defaultMode: 'adaptive', memoryEnabled: true },
    projects: [], sessions: [], artifacts: [], materials: [], knowledge: [], reviews: [], notes: [note], providers: [],
    searchAvailable: false,
  } }));
  await page.route('**/api/notes/' + note.id, async route => {
    if (route.request().method() !== 'PATCH') return route.continue();
    editedFields = route.request().postDataJSON();
    await releaseSave.promise;
    note = { ...note, ...editedFields };
    await route.fulfill({ json: note });
  });
  await openStudy(page);
  await button(page, 'Study library').click();
  await page.getByRole('button', { name: /Original study note/u }).click();
  const edit = page.getByRole('dialog', { name: 'Edit study note' });
  await edit.getByRole('textbox', { name: 'Title', exact: true }).fill(latest.title);
  await edit.getByRole('textbox', { name: 'Note', exact: true }).fill(latest.content);
  let saved;
  try {
    await button(edit, 'Flashcards').click();
    await expect.poll(() => editedFields).toEqual(latest);
    await expect(edit).toBeVisible();
    await expect(edit.getByRole('textbox', { name: 'Title', exact: true })).toHaveAttribute('readonly', '');
    await expect(edit.getByRole('textbox', { name: 'Note', exact: true })).toHaveAttribute('readonly', '');
    await expect(editor(page)).toHaveCount(0);
    saved = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith('/api/notes/' + note.id));
  } finally {
    releaseSave.resolve();
  }
  const result = await saved;
  expect(result.ok()).toBe(true);
  expect(await result.json()).toMatchObject({ id: note.id, ...latest });
  await expect(edit).toBeHidden();
  await expect(button(page, 'Flashcards')).toHaveAttribute('aria-pressed', 'true');
  await expect(editor(page)).toHaveValue(`Create flashcards from this note.\n\n# ${latest.title}\n${latest.content}`);
});

test('tutor Markdown activates only exact server-provided citations', async ({ page }) => {
  const sessionId = randomUUID();
  const messageId = randomUUID();
  const createdAt = new Date().toISOString();
  const session = {
    id: sessionId, title: 'Citation safety', mode: 'adaptive', projectId: null, parentSessionId: null,
    archived: false, temporary: false, updatedAt: createdAt,
  };
  const content = [
    'Supported citation [S1](<https://trusted.example/source>).',
    'Blocked links: [private history](<https://attacker.example/collect?value=private-history>),',
    '[trusted-looking text](<https://trusted.example/source>), [S2](<https://trusted.example/source>),',
    '[local service](<http://127.0.0.1/admin>), [data target](<data:text/plain,private-history>),',
    '[file target](<file:///etc/passwd>), and [script target](<javascript:alert(1)>).',
  ].join(' ');
  const detail = {
    session,
    messages: [{ id: messageId, role: 'assistant', content, activity: 'learning', createdAt }],
    artifacts: [{
      id: randomUUID(), sessionId, messageId, state: {}, stateVersion: 0, updatedAt: createdAt,
      component: { type: 'sources', title: 'Web sources', sources: [{ title: '[S1] Trusted source', url: 'https://trusted.example/source' }] },
    }],
    materials: [], notes: [],
  };
  await page.route(isWorkspace, async route => {
    const response = await route.fetch();
    const workspace = await response.json();
    workspace.sessions.unshift(session);
    await route.fulfill({ response, json: workspace });
  });
  await page.route('**/api/sessions/' + sessionId, route => route.fulfill({ json: detail }));

  await openStudy(page, '/?session=' + sessionId);
  const answer = page.getByRole('article');
  await expect(answer.getByRole('link', { name: 'S1', exact: true })).toHaveAttribute('href', 'https://trusted.example/source');
  for (const label of ['private history', 'trusted-looking text', 'S2', 'local service', 'data target', 'file target', 'script target']) {
    await expect(answer.getByRole('link', { name: label, exact: true })).toHaveCount(0);
    await expect(answer.getByText(label, { exact: true })).toBeVisible();
  }

  await page.reload();
  await expect(page.getByRole('article').getByRole('link', { name: 'S1', exact: true })).toHaveAttribute('href', 'https://trusted.example/source');
  await expect(page.getByRole('article').getByRole('link', { name: 'private history', exact: true })).toHaveCount(0);
});

test('accepting the tutor’s flashcard offer saves an interactive deck in the same conversation', async ({ page }) => {
  await openStudy(page);
  await submit(page, 'Explain Python list basics');
  await expect(page.getByRole('article').getByText(/Would you like me to make four flashcards\?/)).toBeVisible();
  const originalSession = currentSession(page);

  await submit(page, 'Yes, please');
  const deck = page.getByRole('region', { name: 'Flashcards' });
  await deck.getByRole('button', { name: /Reveal answer/u }).click();
  await expect(button(deck, 'Good')).toBeVisible();
  await button(deck, 'Good').click();
  await expect(deck.getByText('Card 2 of 4')).toBeVisible();
  const detail = await sessionDetail(page);
  const saved = detail.artifacts.find(artifact => artifact.component.type === 'flashcards');
  expect(saved?.component.cards).toHaveLength(4);
  expect(currentSession(page)).toBe(originalSession);

  await page.reload();
  await page.getByRole('button', { name: /Python list flashcards/u }).click();
  await expect(deck.getByRole('button', { name: /Show question|Reveal answer/u })).toBeVisible();
  expect((await sessionDetail(page)).artifacts.some(artifact => artifact.id === saved.id)).toBe(true);

  const flipSaved = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().endsWith('/api/artifacts/' + saved.id));
  await deck.getByRole('button', { name: /Reveal answer/u }).click();
  expect((await flipSaved).ok()).toBe(true);
  const dueCard = saved.component.cards[2];
  await page.getByRole('button', { name: /^Revision queue/u }).click();
  await page.getByRole('button').filter({ hasText: dueCard.front }).click();
  await expect(deck.getByText('Question', { exact: true })).toBeVisible();
  await expect(deck.getByText(dueCard.front, { exact: true })).toBeVisible();
  await expect(deck.getByText(dueCard.back, { exact: true })).toHaveCount(0);
  await expect(button(deck, 'Good')).toHaveCount(0);
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('heading', { name: 'Session history', exact: true })).toBeVisible();
  await expect(deck).toHaveCount(0);
});

test('Adaptive Study starts with a plan and a worked example before optional practice', async ({ page }) => {
  await openStudy(page);
  await submit(page, 'Teach me binary search');
  const lesson = page.getByRole('article').filter({ hasText: 'Pick the middle value' });
  await expect(lesson.getByText(/In \[2, 4, 6, 8, 10\]/u)).toBeVisible();
  const check = page.getByRole('region', { name: 'Knowledge check' });
  await expect(check).toHaveCount(0);
  const plan = page.getByRole('region', { name: 'Roadmap' });
  await button(page, 'Study plan').click();
  await expect(plan.getByRole('button', { name: /Find when an answer is missing/u })).toBeVisible();
  const { artifacts } = await sessionDetail(page);
  expect(artifacts.map(artifact => artifact.component.type)).toEqual(['roadmap']);
  expect(artifacts.filter(artifact => artifact.component.type === 'roadmap')).toMatchObject([
    { component: { title: 'Binary search study plan' }, state: { adaptivePlan: true } },
  ]);

  await expect(button(page, 'Review with flashcards')).toHaveCount(0);
  await button(page, 'Try one question').click();
  await expect(check.getByText('What happens to the search range at each step?')).toBeVisible();
  const questions = (await sessionDetail(page)).artifacts.filter(artifact => artifact.component.type === 'quiz');
  expect(questions).toHaveLength(1);

  await submit(page, 'I don’t know how');
  const workedExample = page.getByRole('article').filter({ hasText: 'Step 1: Start with the full search range' });
  await expect(workedExample.getByText(/Step 3: Keep only the half that can contain the target/u)).toBeVisible();
  const detail = await sessionDetail(page);
  expect(detail.session.mode).toBe('adaptive');
  expect(detail.artifacts.filter(artifact => artifact.component.type === 'quiz').map(artifact => artifact.id)).toEqual([questions[0].id]);
});

test('Adaptive Study spaces out its practice and flashcard suggestions', async ({ page }) => {
  await openStudy(page);
  await submit(page, 'Teach me binary search');
  await expect(button(page, 'Try one question')).toBeVisible();

  await submit(page, 'Teach me another binary search example.');
  await expect(page.getByRole('article').getByText(/Here is another example/u)).toBeVisible();
  await expect(button(page, 'Try one question')).toHaveCount(0);
  await expect(button(page, 'Review with flashcards')).toHaveCount(0);

  await submit(page, 'Teach me one more binary search example.');
  await expect(page.getByRole('article').getByText(/Here is one more example/u)).toBeVisible();
  await expect(button(page, 'Try one question')).toHaveCount(0);
  await expect(button(page, 'Review with flashcards')).toBeVisible();
  expect((await sessionDetail(page)).artifacts.map(artifact => artifact.component.type)).toEqual(['roadmap']);

  await button(page, 'Review with flashcards').click();
  const deck = page.getByRole('region', { name: 'Flashcards' });
  await expect(deck.getByRole('heading', { name: 'Binary search flashcards' })).toBeVisible();
  expect((await sessionDetail(page)).artifacts.find(artifact => artifact.component.type === 'flashcards')?.component.cards).toHaveLength(3);
  await expect(button(page, 'Review with flashcards')).toHaveCount(0);
});

test('the same saved study plan guides the next lesson after a mode change and reload', async ({ page }) => {
  await openStudy(page);
  await submit(page, 'Teach me binary search');
  await expect(page.getByText('Current step: Pick the middle value', { exact: true })).toBeVisible();
  const initial = await sessionDetail(page);
  const roadmap = initial.artifacts.find(artifact => artifact.state.adaptivePlan === true);
  expect(roadmap?.component.type).toBe('roadmap');

  await button(page, 'Study plan').click();
  const plan = page.getByRole('region', { name: 'Roadmap' });
  await button(plan, 'Mark complete').click();
  await expect.poll(async () => (await sessionDetail(page)).artifacts.find(artifact => artifact.id === roadmap.id)?.state.completed).toEqual([0]);
  await expect(page.getByText('Current step: Find when an answer is missing', { exact: true })).toBeVisible();

  const modes = page.getByRole('navigation', { name: 'Learning modes' });
  await button(modes, 'Personal Study').click();
  await expect.poll(async () => (await sessionDetail(page)).session.mode).toBe('personal');
  await page.reload();
  await expect(button(modes, 'Personal Study')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText('Current step: Find when an answer is missing', { exact: true })).toBeVisible();
  await button(page, 'Study plan').click();
  await expect(plan.getByRole('progressbar', { name: 'Roadmap progress' })).toHaveAttribute('aria-valuenow', '1');
  await submit(page, 'Teach me the current step.');
  await expect(page.getByRole('article').getByText(/Stop looking when there are no positions left/u)).toBeVisible();

  const detail = await sessionDetail(page);
  expect(detail.session.id).toBe(initial.session.id);
  expect(detail.artifacts.filter(artifact => artifact.component.type === 'roadmap').map(artifact => artifact.id)).toEqual([roadmap.id]);
  expect(detail.artifacts.filter(artifact => artifact.component.type === 'quiz')).toHaveLength(0);
});

test('rapid mode changes save in order and a failed change restores the saved mode', async ({ page, baseURL }) => {
  const created = await page.request.post('/api/sessions', { headers: { origin: baseURL }, data: { title: 'Learning modes' } });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const path = '/api/sessions/' + id;
  await openStudy(page, '/?session=' + id);

  const firstStarted = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const committed = [];
  const orderErrors = [];
  await page.route(path, async route => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    const { mode } = route.request().postDataJSON();
    if (mode === 'personal') {
      firstStarted.resolve();
      await releaseFirst.promise;
    } else if (mode === 'quiz' && !committed.includes('personal')) {
      orderErrors.push(mode);
    } else if (mode === 'plan') {
      return route.fulfill({ status: 503, json: { error: 'Could not save the learning mode.' } });
    }
    const response = await route.fetch();
    if (response.ok()) committed.push(mode);
    await route.fulfill({ response });
  });

  try {
    await button(page, 'Personal Study').click();
    await firstStarted.promise;
    await button(page, 'Quiz').click();
    await expect(button(page, 'Quiz')).toHaveAttribute('aria-pressed', 'true');
  } finally {
    releaseFirst.resolve();
  }
  await expect.poll(() => committed).toEqual(['personal', 'quiz']);
  expect(orderErrors).toEqual([]);
  await button(page, 'Plan').click();
  await expect(page.getByRole('alert').filter({ hasText: 'Could not save the learning mode.' })).toBeVisible();
  await expect(button(page, 'Quiz')).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect(button(page, 'Quiz')).toHaveAttribute('aria-pressed', 'true');
  expect((await sessionDetail(page)).session.mode).toBe('quiz');
});

test('an Adaptive Study answer asking for help opens a walkthrough without awarding mastery', async ({ page }) => {
  await openStudy(page);
  await submit(page, 'Quiz me on binary search');
  const check = page.getByRole('region', { name: 'Knowledge check' });
  await expect(check.getByText('What happens to the search range at each step?')).toBeVisible();
  const questions = (await sessionDetail(page)).artifacts.filter(artifact => artifact.component.type === 'quiz');
  expect(questions).toHaveLength(1);

  await check.getByRole('textbox').fill('I dont remember how to write the code for this');
  await button(check, 'Check answer').click();
  const walkthrough = page.getByRole('article').filter({ hasText: 'Step 1: Start with the full search range' });
  await expect(walkthrough.getByText(/Step 3: Keep only the half that can contain the target/u)).toBeVisible();

  const detail = await sessionDetail(page);
  const savedQuestions = detail.artifacts.filter(artifact => artifact.component.type === 'quiz');
  expect(savedQuestions).toMatchObject([{ id: questions[0].id, state: { done: true, quizOutcome: 'revealed' } }]);
  const exported = await page.request.get('/api/export');
  expect(exported.ok()).toBe(true);
  expect((await exported.json()).evidence).toEqual([]);
});

test('an Adaptive Study check reopens after refresh and progresses to independent application', async ({ page }) => {
  await openStudy(page);
  await submit(page, 'Quiz me on binary search');
  const check = page.getByRole('region', { name: 'Knowledge check' });
  await expect(check.getByText('Starting check', { exact: true })).toBeVisible();
  const originalSession = currentSession(page);
  const answer = check.getByRole('textbox');
  await answer.fill('The remaining range is cut in half.');
  await expect(answer).toBeFocused();
  await page.reload();
  await expect(check.getByText('Starting check', { exact: true })).toBeVisible();
  await expect(answer).toHaveValue('The remaining range is cut in half.');
  await button(check, 'Check answer').click();
  await button(check, 'Next question').click();
  await expect(check.getByText('Application check', { exact: true })).toBeVisible();
  await expect(check.getByText('How would you use binary search to find an unused seat number?')).toBeVisible();
  expect(currentSession(page)).toBe(originalSession);
  expect((await sessionDetail(page)).session.mode).toBe('adaptive');
});

test('on mobile, a learner can stop grading without closing the Adaptive Study check', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await expect(editor(page)).toBeEnabled();
  await submit(page, 'Quiz me on binary search');
  await page.getByRole('button', { name: /Binary search activity Starting check/u }).click();
  const check = page.getByRole('region', { name: 'Knowledge check' });
  const answer = check.getByRole('textbox');
  await answer.fill('The remaining range is cut in half.');

  const releaseGrade = Promise.withResolvers();
  await page.route(isTurn, async route => {
    await releaseGrade.promise;
    await route.abort().catch(() => undefined);
  });

  try {
    const grade = page.waitForRequest(request => request.method() === 'POST' && isTurn.test(request.url()));
    await button(check, 'Check answer').click();
    const { requestId } = (await grade).postDataJSON();
    const stop = page.waitForRequest(request => request.method() === 'DELETE' && request.url().endsWith('/turns/' + requestId));
    await button(page.getByRole('complementary', { name: 'Learning workspace' }), 'Stop response').click();
    await stop;
    await expect(button(check, 'Check answer')).toBeEnabled();
    await expect(answer).toHaveValue('The remaining range is cut in half.');
  } finally {
    releaseGrade.resolve();
  }
});

test('a scheduled retention check appears while the revision queue stays open', async ({ page }) => {
  const now = Date.now();
  await page.clock.install({ time: now });
  const concept = {
    id: randomUUID(), projectId: null, concept: 'Hashing', mastery: 80, evidenceCount: 2,
    misconception: null, dueAt: null, verificationDueAt: new Date(now + 60_000).toISOString(), masteryStatus: 'provisional',
  };
  await page.route(isWorkspace, async route => {
    const response = await route.fetch();
    const workspace = await response.json();
    workspace.knowledge = [concept];
    await route.fulfill({ response, json: workspace });
  });

  await openStudy(page);
  const revisionQueue = page.getByRole('button', { name: /^Revision queue/u });
  await revisionQueue.click();
  const check = button(page, 'Check retention for Hashing');
  await expect(check).toHaveCount(0);
  await page.clock.fastForward(61_000);
  await expect(check).toBeVisible();
  await expect(revisionQueue.locator('.nav-count')).toHaveText('1');
});

test('a scheduled flashcard appears while the revision queue stays open', async ({ page, baseURL }) => {
  const now = Date.now();
  await page.clock.install({ time: now });
  const headers = { origin: baseURL };
  const deck = await page.request.post('/api/decks/import', { headers, data: {
    title: 'Capital cities', text: 'Capital of France?\tParis',
  } });
  expect(deck.status()).toBe(201);
  const { artifact } = await deck.json();
  const review = await page.request.post(`/api/artifacts/${artifact.id}/review`, { headers, data: {
    cardIndex: 0, rating: 'again', revision: 0,
  } });
  expect(review.ok()).toBe(true);
  const { dueAt } = await review.json();

  await openStudy(page);
  const queue = page.getByRole('button', { name: /^Revision queue/u });
  await queue.click();
  const card = page.getByRole('button', { name: /Capital of France\?/u });
  await expect(card).toHaveCount(0);
  await expect(queue.locator('.nav-count')).toHaveCount(0);
  await page.clock.fastForward(Date.parse(dueAt) - now + 5_000);
  await expect(card).toBeVisible();
  await expect(queue.locator('.nav-count')).toHaveText('1');
});

test('the revision queue sends a saved retention draft for the correct project concept', async ({ page }) => {
  const response = await page.request.post('/api/projects', { data: { title: 'Algorithms', color: '#8056c9' } });
  expect(response.ok()).toBe(true);
  const project = await response.json();
  const concept = {
    id: randomUUID(), projectId: project.id, concept: 'Binary search', mastery: 80, evidenceCount: 1,
    misconception: null, dueAt: null, verificationDueAt: new Date(Date.now() - 60_000).toISOString(), masteryStatus: 'provisional',
  };
  await page.route(isWorkspace, async route => {
    const result = await route.fetch();
    const workspace = await result.json();
    workspace.knowledge = [concept, { ...concept, id: randomUUID(), concept: 'Memoization', masteryStatus: 'verified', verificationDueAt: new Date(Date.now() + 60_000).toISOString() }];
    await route.fulfill({ response: result, json: workspace });
  });
  await page.route('**/api/knowledge/' + concept.id + '/evidence', route => route.fulfill({ json: { evidence: [] } }));
  await page.route(isTurn, route => route.fulfill({ status: 409, json: { error: 'Fixture retention request received.' } }));

  await openStudy(page);
  await page.getByRole('button', { name: /^Revision queue/u }).click();
  await expect(button(page, 'Check retention for Binary search Algorithms')).toBeVisible();
  await expect(page.getByText(/Verified mastery/u)).toBeVisible();
  await expect(page.getByRole('button', { name: /Check retention for Memoization/u })).toHaveCount(0);
  await page.getByRole('button', { name: /^Binary search Provisional mastery/u }).click();
  const detail = page.getByRole('dialog', { name: 'Binary search' });
  await expect(detail.getByText('Provisional mastery', { exact: true })).toBeVisible();
  await button(detail, 'Check retention').click();
  await expect(editor(page)).toHaveValue('Check what I remember about Binary search.');
  await page.reload();
  await expect(button(page, 'Cancel retention check')).toBeVisible();
  await expect(button(page, 'Temporary study')).toBeDisabled();
  await expect(button(page, 'Adaptive Study')).toHaveAttribute('aria-pressed', 'true');
  const turn = page.waitForRequest(request => request.method() === 'POST' && isTurn.test(request.url()));
  await button(page, 'Send message').click();
  expect((await turn).postDataJSON()).toMatchObject({ mode: 'adaptive', teachingReviewConceptId: concept.id });
  await expect(page.getByRole('alert').filter({ hasText: 'Fixture retention request received.' })).toBeVisible();
  expect((await sessionDetail(page)).session).toMatchObject({ projectId: project.id, mode: 'adaptive', temporary: false });
  await expect(button(page, 'Cancel retention check')).toBeVisible();
});

test('Next question keeps a fixed-length quiz in its original session and reopens the saved question', async ({ page }) => {
  await openStudy(page);
  await button(page, 'Quiz').click();
  await page.getByText('Quiz options', { exact: true }).click();
  await page.getByLabel('Quiz difficulty').selectOption('beginner');
  await page.getByLabel('Question type').selectOption('multiple-choice');
  await page.getByLabel('Quiz length').selectOption('3');
  await submit(page, 'Create a beginner quiz about Python lists.');

  const quiz = page.getByRole('region', { name: 'Knowledge check' });
  const questionsSeen = [];
  await expect(quiz.getByText('Question 1 of 3')).toBeVisible();
  const originalSession = currentSession(page);
  expect(originalSession).toBeTruthy();

  for (let index = 1; index <= 3; index++) {
    await expect(quiz.getByText('Question ' + index + ' of 3')).toBeVisible();
    const question = await quiz.locator('.lw-quiz-question').innerText();
    expect(questionsSeen).not.toContain(question);
    questionsSeen.push(question);
    await expect(quiz.getByRole('radio')).toHaveCount(3);
    await quiz.getByRole('radio').first().check();
    await button(quiz, 'Check answer').click();
    if (index === 3) break;
    await button(quiz, 'Next question').click();
    await expect(quiz.getByText('Question ' + (index + 1) + ' of 3')).toBeVisible();
    expect(currentSession(page)).toBe(originalSession);
  }

  await button(quiz, 'View quiz results').click();
  await expect(quiz.getByRole('region', { name: 'Quiz results' }).getByText('3 questions completed')).toBeVisible();
  await page.reload();
  await expect(quiz.getByText('Question 3 of 3')).toBeVisible();
  const workspace = await (await page.request.get('/api/workspace')).json();
  expect(workspace.sessions.map(session => session.id)).toEqual([originalSession]);
  expect(workspace.artifacts.filter(artifact => artifact.component.type === 'quiz')).toHaveLength(3);
});

test('retrying an interrupted turn after refresh keeps the draft, attachment and request ID', async ({ page }) => {
  const requests = [];
  const releaseFirstRequest = Promise.withResolvers();
  let uploads = 0;
  await page.route(isTurn, async route => {
    if (route.request().method() === 'POST') {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) await releaseFirstRequest.promise;
    }
    await route.continue();
  });
  await page.route('**/api/materials', async route => {
    if (route.request().method() === 'POST') uploads++;
    await route.continue();
  });
  await openStudy(page);
  const prompt = 'Retry browser fixture ' + randomUUID();
  const filename = 'retry-notes.txt';
  await page.locator('input[type=file]').setInputFiles({
    name: filename, mimeType: 'text/plain', buffer: Buffer.from('Notes about Python lists.'),
  });
  try {
    await submit(page, prompt);
    await expect.poll(() => requests.length).toBe(1);
    await expect(page.getByRole('status').filter({ hasText: 'Preparing your reply…' })).toBeVisible();
    await expect(page.locator('.thread').getByText(prompt, { exact: true })).toHaveCount(1);
    await expect(editor(page)).toHaveCount(0);
    await expect(page.locator('.thread-composer').getByText('browser-fixture', { exact: true })).toBeVisible();
    await expect(button(page, 'Stop response')).toHaveCount(1);
    await expect(button(page, 'Send message')).toHaveCount(0);
  } finally {
    releaseFirstRequest.resolve();
  }
  await expect(page.getByRole('main').getByRole('alert')).toBeVisible();
  await expect(button(page, 'Send message')).toBeEnabled();
  expect(requests).toHaveLength(1);
  const id = currentSession(page);
  expect(id).toBeTruthy();

  await page.reload();
  await expect(editor(page)).toHaveValue(prompt);
  await expect(button(page, 'Remove ' + filename)).toBeVisible();
  await button(page, 'Send message').click();
  // The completed message renders after the stream confirms the save.
  await expect(page.getByRole('article').getByText(fixtureReply, { exact: true })).toBeVisible();
  await expect(editor(page)).toHaveValue('');
  expect(currentSession(page)).toBe(id);
  expect(requests).toHaveLength(2);
  expect(requests[0].requestId).toMatch(/^[0-9a-f-]{36}$/u);
  expect(requests[1].requestId).toBe(requests[0].requestId);
  expect(requests[1].materialIds).toEqual(requests[0].materialIds);
  expect(uploads).toBe(1);
  const detail = await sessionDetail(page);
  expect(detail.messages.map(message => message.content)).toEqual([prompt, fixtureReply]);
  expect(detail.materials.map(material => material.name)).toEqual([filename]);
});

test('refresh recovers a new session whose create response was lost', async ({ page }) => {
  const creations = [];
  await page.route('**/api/sessions', async route => {
    if (route.request().method() !== 'POST') {
      await route.continue();
      return;
    }
    const payload = route.request().postDataJSON();
    const persisted = await route.fetch();
    expect(persisted.ok()).toBe(true);
    const session = await persisted.json();
    creations.push({ session, payload });
    await route.abort('connectionreset');
  });
  await openStudy(page);
  const prompt = 'Recover the new browser session';
  await submit(page, prompt);
  await expect(page.getByRole('main').getByRole('alert')).toBeVisible();
  expect(creations).toHaveLength(1);
  expect(creations[0].session.id).toBe(creations[0].payload.clientSessionId);
  await page.reload();
  await expect(editor(page)).toHaveValue(prompt);
  await button(page, 'Send message').click();
  await expect(page.getByText(fixtureReply, { exact: true })).toBeVisible();
  expect(currentSession(page)).toBe(creations[0].session.id);
  expect(creations).toHaveLength(1);
  const workspace = await (await page.request.get('/api/workspace')).json();
  expect(workspace.sessions.map(session => session.id)).toEqual([creations[0].session.id]);
});

test('recovery reads the committed turn when the browser loses the final stream event', async ({ page }) => {
  const requests = [];
  const statusUrls = [];
  await page.route(isRecovery, async route => {
    if (route.request().method() === 'GET') statusUrls.push(route.request().url());
    await route.continue();
  });
  await page.route(isTurn, async route => {
    requests.push(route.request().postDataJSON());
    const committed = await route.fetch();
    const events = await committed.text();
    expect(events).toContain('"type":"done"');
    // The saved answer reaches the app only through turn reconciliation.
    await route.fulfill({
      status: 200, contentType: 'application/x-ndjson',
      body: JSON.stringify({ type: 'delta', text: 'An incomplete stream.' }) + '\n',
    });
  });
  await openStudy(page);
  const prompt = 'Recover a saved browser turn';
  await submit(page, prompt);
  await expect(page.getByText(fixtureReply, { exact: true })).toBeVisible();
  await expect(editor(page)).toHaveValue('');
  expect(requests).toHaveLength(1);
  expect(statusUrls.some(url => url.endsWith('/turns/' + requests[0].requestId))).toBe(true);
  expect((await sessionDetail(page)).messages.map(message => message.content)).toEqual([prompt, fixtureReply]);
  await page.reload();
  await expect(page.getByText(fixtureReply, { exact: true })).toHaveCount(1);
  expect(requests).toHaveLength(1);
});

test('ChatGPT plan recovers a stale model selection and uses the chosen reasoning effort with one approval', async ({ page }) => {
  const model = 'gpt-6.2-sol';
  const connectionId = randomUUID();
  const effortOptions = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const capabilities = {
    text: true, streaming: true, structuredOutputs: 'validated', reasoningEffort: true, reasoningEfforts: effortOptions,
    defaultReasoningEffort: 'low', studyContextCharacters: 16_000,
  };
  const requests = [];
  const approvals = [];
  let granted = false;
  let createdSession;
  let workspace;
  const firstSummary = 'Compare the examples.';
  const finalSummary = 'Compare the examples and identify a shared pattern.';

  // Fake account approval and cloud inference here. Test the real OAuth adapter separately in siwc.test.ts.
  await page.route(isWorkspace, async route => {
    workspace ??= await (await route.fetch()).json();
    workspace.user = { ...workspace.user, email: null, isGuest: false, chatgptLinked: true };
    workspace.providers = [{
      id: 'chatgpt', name: 'ChatGPT plan', enabled: true, requiresKey: false, acceptsUserKey: false, funding: 'chatgpt-plan',
      defaultModel: model, models: [model], modelNames: { [model]: 'GPT-6.2-Sol' }, capabilities, modelCapabilities: { [model]: capabilities },
      chatgptApproval: { connectionId, granted },
    }];
    workspace.settings.provider ??= { id: 'chatgpt', model: 'retired-study-model' };
    await route.fulfill({ json: workspace });
  });
  await page.route('**/api/settings', async route => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    const response = await route.fetch();
    if (response.ok()) workspace.settings = await response.json();
    await route.fulfill({ response });
  });
  await page.route('**/api/siwc/approval', async route => {
    approvals.push(route.request().postDataJSON());
    granted = true;
    await route.fulfill({ status: 204 });
  });
  await page.route('**/api/sessions', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const response = await route.fetch();
    if (response.ok()) createdSession = await response.json();
    await route.fulfill({ response });
  });
  await page.route(isTurn, async route => {
    const payload = route.request().postDataJSON();
    requests.push(payload);
    const id = new URL(route.request().url()).pathname.split('/').at(-2);
    expect(createdSession?.id).toBe(id);
    const createdAt = new Date().toISOString();
    const text = 'ChatGPT fixture answer ' + requests.length;
    const userMessage = { id: randomUUID(), role: 'user', content: payload.content, createdAt };
    const assistantMessage = { id: randomUUID(), role: 'assistant', content: text, createdAt, provider: 'chatgpt', model };
    const events = [
      ...(requests.length === 1 ? [
        { type: 'reasoning_summary', text: firstSummary },
        { type: 'reasoning_summary', text: finalSummary },
      ] : []),
      { type: 'delta', text },
      { type: 'done', session: createdSession, userMessage, assistantMessage, artifacts: [] },
    ];
    await route.fulfill({ contentType: 'application/x-ndjson', body: events.map(event => JSON.stringify(event)).join('\n') + '\n' });
  });

  await openStudy(page);
  const firstPrompt = 'Practice with the ChatGPT fixture.';
  await editor(page).fill(firstPrompt);
  await expect(page.getByText('The selected ChatGPT model is unavailable.', { exact: true })).toBeVisible();
  await expect(button(page, 'Send message')).toBeDisabled();
  await editor(page).press('Enter');
  await expect(editor(page)).toHaveValue(firstPrompt);
  expect(requests).toHaveLength(0);
  await button(page, 'Choose ChatGPT model').click();
  const settings = page.getByRole('dialog', { name: 'Settings' });
  const modelSelection = settings.getByRole('combobox', { name: 'Model', exact: true });
  await expect(modelSelection).toHaveValue('');
  await expect(button(settings, 'Save model preference')).toBeDisabled();
  await modelSelection.selectOption(model);
  await button(settings, 'Save model preference').click();
  await expect(settings.getByText('Model preference saved.', { exact: true })).toBeVisible();
  await button(settings, 'Account & data').click();
  await expect(settings.getByText('ChatGPT sign-in linked', { exact: true })).toBeVisible();
  await expect(button(settings, 'Link ChatGPT sign-in')).toHaveCount(0);
  await button(settings, 'Close dialog').click();
  const effort = page.getByRole('combobox', { name: 'Reasoning effort' });
  await expect(effort).toHaveValue('');
  expect(await effort.locator('option').evaluateAll(options => options.map(option => option.value))).toEqual(['', ...effortOptions]);
  await effort.selectOption('xhigh');
  await expect(editor(page)).toHaveValue(firstPrompt);
  await button(page, 'Send message').click();
  const approval = page.getByRole('dialog', { name: 'Allow ChatGPT study requests' });
  await expect(approval).toBeVisible();
  expect(requests).toHaveLength(0);
  await button(approval, 'Allow and continue').click();
  await expect(approval).toBeHidden();
  await expect(page.getByText('Using ChatGPT plan')).toBeVisible();
  await expect(editor(page)).toHaveValue('Practice with the ChatGPT fixture.');
  await button(page, 'Send message').click();
  const firstReply = page.getByRole('article').filter({ hasText: 'ChatGPT fixture answer 1' });
  await expect(firstReply).toBeVisible();
  const summary = firstReply.getByText('Reasoning summary', { exact: true });
  await expect(summary).toBeVisible();
  await expect(firstReply.getByText(finalSummary, { exact: true })).toBeHidden();
  await summary.click();
  await expect(firstReply.getByText(finalSummary, { exact: true })).toBeVisible();
  await expect(firstReply.getByText(firstSummary, { exact: true })).toHaveCount(0);
  await effort.selectOption('');
  await submit(page, 'A second ChatGPT fixture prompt.');
  const secondReply = page.getByRole('article').filter({ hasText: 'ChatGPT fixture answer 2' });
  await expect(secondReply).toBeVisible();
  await expect(secondReply.getByText('Reasoning summary', { exact: true })).toHaveCount(0);
  expect(approvals).toEqual([{ connectionId, approved: true }]);
  expect(requests.map(payload => payload.chatgptConnectionId)).toEqual([connectionId, connectionId]);
  expect(requests.map(payload => payload.provider.reasoningEffort)).toEqual(['xhigh', undefined]);
  // Sending also refreshes the workspace. Drain intercepted requests before the page closes.
  await page.unrouteAll({ behavior: 'wait' });
});

test('an oversized model context keeps the complete learner draft across reload', async ({ page }) => {
  await openStudy(page);
  const value = 'ക'.repeat(13_000) + ' END_MARKER';
  const rejected = page.waitForResponse(response => isTurn.test(response.url()) && response.request().method() === 'POST');
  await submit(page, value);
  const response = await rejected;
  expect(response.status()).toBe(422);
  expect(await response.json()).toMatchObject({ code: 'context_too_large', details: { contextWindowTokens: 8192 } });
  await expect(page.getByText(/estimated input budget.*Shorten or split your message/u)).toBeVisible();
  await expect(editor(page)).toHaveValue(value);
  expect((await sessionDetail(page)).messages).toHaveLength(0);
  await page.reload();
  await expect(editor(page)).toHaveValue(value);
});
