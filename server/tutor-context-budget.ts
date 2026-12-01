import { HttpError } from './http';

export { learnerMessageLimit } from '../shared/protocol';

export function learnerMessageTooLarge(details: { maxCharacters?: number; maxInputTokens?: number; contextWindowTokens?: number; outputTokens?: number }) {
  const limit = details.maxCharacters
    ? `Messages can contain at most ${details.maxCharacters.toLocaleString('en-US')} characters.`
    : `This model has an estimated input budget of ${details.maxInputTokens?.toLocaleString('en-US')} tokens after reserving space for its reply. Your message and required tutor context exceed that budget.`;
  return new HttpError(422, limit + ' Shorten or split your message, or attach the reference as a study material.', 'context_too_large', details);
}

// A conservative estimate for mixed prose, code and JSON when the provider tokenizer is
// unavailable. ASCII alphanumeric runs use at most three characters per estimated token;
// punctuation and each non-ASCII UTF-8 byte use one. It is intentionally a heuristic.
export function estimatedTokens(value: string): number {
  let count = 0;
  for (const part of value.matchAll(/[A-Za-z0-9]+|[^A-Za-z0-9]+/gu)) {
    count += /^[A-Za-z0-9]/u.test(part[0]) ? Math.ceil(part[0].length / 3) : Buffer.byteLength(part[0]);
  }
  return count;
}

export function contextWindow(modelTokens?: number, override?: number, fallback = 8192): number {
  const configured = override ?? Number(process.env.STUDY_CONTEXT_WINDOW_TOKENS || NaN);
  const localLimit = Number.isSafeInteger(configured) && configured >= 1024 ? configured : undefined;
  return modelTokens ? Math.min(modelTokens, localLimit ?? modelTokens) : localLimit ?? fallback;
}
