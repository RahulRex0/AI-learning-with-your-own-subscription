import { sourceSchema, type Source } from '../shared/protocol';

interface SearchCandidate {
  title?: unknown;
  url?: unknown;
  description?: unknown;
}

interface SearchBackend {
  name: string;
  collectionTitle: string;
  request: (query: string) => { url: URL; headers?: HeadersInit };
  decode: (data: unknown) => SearchCandidate[];
}

const researchLeadIn = /^(?:please\s+)?(?:explain|describe|define|summari[sz]e|research|teach me about|tell me about|find information (?:about|on)|give me an overview of|what is|what are)\s+/iu;
const citationRequest = /^(?:and\s+)?(?:please\s+)?(?:cite|link to|use|add|include|provide|give(?: me)?)\s+(?:(?:an?|the|one|two|three|real|reliable|credible|authoritative|official|primary|working|academic|recent|relevant|supporting|your)\s+)*(?:sources?|citations?|references?|links?)\b/iu;
const responseLength = /\s+(?:in|using)\s+(?:(?:exactly|about|under|at most|no more than)\s+)?(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|a few)\s+(?:sentences?|paragraphs?|words?|bullet points?|lines?)$/iu;
const responseStyle = /\s+(?:briefly|concisely|step by step|in plain English|in simple terms|with (?:an? )?examples?)$/iu;

export function researchQueryFor(prompt: string, explicit?: string): string {
  if (explicit?.trim()) return explicit.slice(0, 400);
  const compact = prompt.trim().replace(/\s+/gu, ' ');
  const topicalSentences = compact.split(/(?<=[.!?])\s+/u).filter((sentence) => !citationRequest.test(sentence));
  const clauses = topicalSentences.join(' ').split(/(?<=[,;])\s+/u);
  while (clauses.length > 1 && citationRequest.test(clauses.at(-1) ?? '')) {
    clauses.pop();
  }
  const topic = clauses.join(' ')
    .replace(researchLeadIn, '')
    .replace(/[.!?,;]+$/u, '')
    .replace(responseStyle, '')
    .replace(responseLength, '')
    .replace(responseStyle, '')
    .trim();
  return (topic || compact).slice(0, 400);
}

function searxngBackend(): SearchBackend | undefined {
  const configured = process.env.SEARXNG_URL?.trim();
  if (!configured) return undefined;
  try {
    const endpoint = new URL(configured);
    if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash || endpoint.search) return undefined;
    if (!/\/search\/?$/u.test(endpoint.pathname)) endpoint.pathname = `${endpoint.pathname.replace(/\/+$/u, '')}/search`;
    return {
      name: 'SearXNG', collectionTitle: 'Web sources',
      request(query) {
        const url = new URL(endpoint);
        url.search = new URLSearchParams({ q: query, format: 'json', safesearch: '1' }).toString();
        return { url };
      },
      decode(value) {
        const data = value as { results?: { title?: unknown; url?: unknown; content?: unknown }[] } | null;
        if (!Array.isArray(data?.results)) return [];
        return data.results.slice(0, 40).map((result) => ({ title: result?.title, url: result?.url, description: result?.content }));
      },
    };
  } catch {
    return undefined;
  }
}

function wikimediaBackend(): SearchBackend | undefined {
  const language = process.env.STUDY_WIKIMEDIA_LANGUAGE?.trim().toLowerCase() || 'en';
  if (!/^[a-z]{2,12}(?:-[a-z]{2,12}){0,2}$/u.test(language)) return undefined;
  const contact = process.env.STUDY_WIKIMEDIA_CONTACT?.trim() ?? '';
  const userAgent = /^[\x20-\x7e]{1,160}$/u.test(contact)
    ? `StudyAI/0.1 (self-hosted educational workspace; ${contact})`
    : 'StudyAI/0.1 (self-hosted educational workspace; MediaWiki research)';

  return {
    name: 'Wikipedia', collectionTitle: 'Wikipedia sources',
    request(query) {
      const url = new URL(`https://${language}.wikipedia.org/w/api.php`);
      url.search = new URLSearchParams({
        action: 'query', generator: 'search', gsrsearch: query, gsrnamespace: '0', gsrlimit: '5',
        prop: 'extracts|info', exintro: '1', explaintext: '1', exsentences: '2', inprop: 'url',
        format: 'json', formatversion: '2', maxlag: '5',
      }).toString();
      return { url, headers: { 'user-agent': userAgent } };
    },
    decode(value) {
      const data = value as {
        error?: unknown;
        query?: { pages?: { title?: unknown; canonicalurl?: unknown; extract?: unknown; index?: number }[] };
      } | null;
      if (data?.error) throw new Error('Wikimedia returned a search error.');
      if (!Array.isArray(data?.query?.pages)) return [];
      return data.query.pages.slice(0, 20)
        .sort((left, right) => (left?.index ?? Infinity) - (right?.index ?? Infinity))
        .map((page) => ({ title: page?.title, url: page?.canonicalurl, description: page?.extract }));
    },
  };
}

function configuredBackend(): SearchBackend | undefined {
  const preference = process.env.STUDY_SEARCH_PROVIDER?.trim().toLowerCase();
  if (preference === 'wikimedia') return wikimediaBackend();
  if (!preference || preference === 'searxng') return searxngBackend();
  return undefined;
}

export function isSearchAvailable(): boolean {
  return Boolean(configuredBackend());
}

export async function searchWeb(query: string, signal?: AbortSignal): Promise<{
  sources: Source[];
  collectionTitle?: string;
  notice?: string;
}> {
  const backend = configuredBackend();
  if (!backend) return { sources: [], notice: 'Web research is unavailable on this instance.' };
  // Only the active search query is sent. History, study materials and progress stay out of research requests.
  const { url, headers } = backend.request(query.slice(0, 400));
  const timeout = AbortSignal.timeout(8000);
  try {
    const response = await fetch(url, {
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: 'error',
      headers: { accept: 'application/json', ...headers },
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error('Search unavailable');
    }
    const candidates = backend.decode(await response.json());
    const seen = new Set<string>();
    const sources: Source[] = [];
    for (const candidate of candidates) {
      const validated = sourceSchema.safeParse({
        title: typeof candidate.title === 'string' ? candidate.title.slice(0, 130) : candidate.title,
        description: typeof candidate.description === 'string' && candidate.description.trim() ? candidate.description.slice(0, 600) : undefined,
        url: candidate.url,
      });
      if (validated.success && !seen.has(validated.data.url)) {
        seen.add(validated.data.url);
        sources.push(validated.data);
      }
      if (sources.length === 5) break;
    }
    return sources.length
      ? { sources, collectionTitle: backend.collectionTitle }
      : { sources, notice: `${backend.name} returned no sources for this query.` };
  } catch {
    signal?.throwIfAborted();
    return { sources: [], notice: `${backend.name} could not retrieve sources. The tutor continued without web results.` };
  }
}
