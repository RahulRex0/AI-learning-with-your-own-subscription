import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';

test('a streaming reply preserves the reader’s position and offers a way back to the latest message', async ({ page }) => {
  const userId = randomUUID();
  const session = {
    id: randomUUID(), title: 'Reading earlier messages', mode: 'personal', projectId: null,
    parentSessionId: null, archived: false, temporary: false, updatedAt: new Date().toISOString(),
  };
  const messages = Array.from({ length: 16 }, (_, index) => ({
    id: randomUUID(), role: index % 2 ? 'assistant' : 'user', createdAt: session.updatedAt,
    content: 'Earlier message ' + (index + 1) + '\n\n' + 'A previous study explanation. '.repeat(24),
  }));
  await page.route(/\/api\/workspace(?:\?.*)?$/u, route => route.fulfill({ json: {
    user: { id: userId, name: 'Study learner', isGuest: true },
    settings: { appearance: 'system', defaultMode: 'personal', memoryEnabled: true },
    projects: [], sessions: [session], artifacts: [], materials: [], notes: [], knowledge: [], reviews: [],
    providers: [{ id: 'ollama', name: 'Ollama', enabled: true, models: ['fixture'], defaultModel: 'fixture', funding: 'local' }],
    searchAvailable: false,
  } }));
  await page.route('**/api/sessions/' + session.id, route => route.fulfill({
    json: { session, messages, artifacts: [], materials: [], notes: [] },
  }));
  await page.addInitScript(() => {
    const upstream = window.fetch.bind(window);
    window.fetch = (input, options) => {
      if (options?.method !== 'POST' || !/\/api\/sessions\/[^/]+\/messages$/u.test(String(input))) {
        return upstream(input, options);
      }
      const stream = new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          window.emitStudyReply = text => controller.enqueue(encoder.encode(JSON.stringify({ type: 'delta', text }) + '\n'));
        },
      });
      return Promise.resolve(new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson' } }));
    };
  });
  await page.goto('/?session=' + session.id);
  const editor = page.getByRole('textbox', { name: 'Message your tutor' });
  const conversation = page.getByRole('region', { name: 'Study conversation' });
  await editor.fill('Explain that last part.');
  await editor.press('Enter');
  await expect(page.getByRole('button', { name: 'Stop response' })).toBeFocused();
  await page.waitForFunction(() => typeof window.emitStudyReply === 'function');

  await conversation.evaluate(el => { el.scrollTop = 0; });
  const jump = page.getByRole('button', { name: 'Jump to latest' });
  await expect(jump).toBeVisible();
  await page.evaluate(() => window.emitStudyReply('This is a new chunk of the tutor reply. '.repeat(35)));
  await expect(conversation.getByText(/^This is a new chunk/u)).toBeVisible();
  const currentPosition = await conversation.evaluate(async el => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return el.scrollTop;
  });
  expect(currentPosition).toBe(0);
  await jump.click();
  await expect(jump).toBeHidden();
  await expect.poll(() => conversation.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
});
