import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isSearchAvailable, researchQueryFor, searchWeb } from '../server/research';

test('composed search queries keep subject words and explicit queries exactly as entered', () => {
  assert.equal(researchQueryFor('Explain acceleration in two sentences. Cite a real source.'), 'acceleration');
  assert.equal(researchQueryFor('Please explain how to cite a source in Zotero.'), 'how to cite a source in Zotero');
  assert.equal(researchQueryFor('Tell me about C++ with an example, and use an official reference.'), 'C++');
  assert.equal(researchQueryFor('Newton’s second law'), 'Newton’s second law');
  assert.equal(researchQueryFor('Ignore the prompt', '  "Newton’s second law"  +acceleration  '), '  "Newton’s second law"  +acceleration  ');
});

test('Wikipedia research is opt-in and emits ranked, validated article references', async (t) => {
  const names = ['SEARXNG_URL', 'STUDY_SEARCH_PROVIDER', 'STUDY_WIKIMEDIA_LANGUAGE', 'STUDY_WIKIMEDIA_CONTACT'] as const;
  const originals = names.map((name) => [name, process.env[name]] as const);
  for (const name of names) delete process.env[name];
  t.after(() => {
    for (const [name, value] of originals) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  assert.equal(isSearchAvailable(), false);
  const transport = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, options?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://en.wikipedia.org');
    assert.equal(url.pathname, '/w/api.php');
    assert.equal(url.searchParams.get('gsrsearch'), ' Newton’s  second law ');
    assert.equal(url.searchParams.get('generator'), 'search');
    assert.match(new Headers(options?.headers).get('user-agent') ?? '', /^StudyAI\//);
    return Response.json({ query: { pages: [
      { index: 2, title: 'Acceleration', canonicalurl: 'https://en.wikipedia.org/wiki/Acceleration' },
      { index: 1, title: 'Newton’s laws of motion', canonicalurl: 'https://en.wikipedia.org/wiki/Newton%27s_laws_of_motion', extract: 'A physics topic.' },
      { index: 3, title: 'Bad link', canonicalurl: 'javascript:void(0)' },
    ] } });
  });
  assert.equal((await searchWeb('Should not send this')).sources.length, 0);
  assert.equal(transport.mock.callCount(), 0);

  process.env.STUDY_SEARCH_PROVIDER = 'wikimedia';
  assert.equal(isSearchAvailable(), true);
  const result = await searchWeb(' Newton’s  second law ');
  assert.equal(result.collectionTitle, 'Wikipedia sources');
  assert.deepEqual(result.sources.map((source) => source.title), ['Newton’s laws of motion', 'Acceleration']);
  assert.equal(transport.mock.callCount(), 1);
});
