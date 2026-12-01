const cardName = String.raw`\b(?:flash[ -]?cards?|(?:study|review) cards?)\b`;
const createVerb = String.raw`(?:build|create|do|generate|give|make|prepare|provide|show|start|turn)`;
const createCards = String.raw`${createVerb}\b[^.!?\n]{0,105}${cardName}`;
const request = new RegExp(String.raw`(?:^|[.!?;,]\s+)(?:(?:yes|okay|ok|sure)[,.!]?\s+)?(?:(?:please|let['’]s|let us)\s+|(?:can|could|would|will) you\s+(?:please\s+)?)?${createCards}`, 'iu');
const cardRequest = new RegExp(String.raw`^(?:(?:some|a few)\s+)?${cardName}(?:\s*(?:[,!?.]|$)|\s+(?:please|about|on|for|from)\b)`, 'iu');
const optionalOffer = new RegExp(String.raw`\b(?:(?:(?:would|do) you (?:like|want)|how about|ready (?:for|to))\b[^.!?\n]{0,105}${cardName}|(?:i|we) (?:can|could)\s+${createCards})`, 'iu');
const delivery = new RegExp(String.raw`\b(?:(?:let['’]s|let us|i['’]ll|i will|we['’]ll|we will|i['’]m going to)\s+${createCards}|(?:here (?:are|is)|here['’]s)\b[^.!?\n]{0,105}${cardName}|(?:i|we)(?: have|['’]ve)? (?:made|created|generated|prepared)\b[^.!?\n]{0,105}${cardName}|your [^.!?\n]{0,45}${cardName} (?:are|is) ready)`, 'iu');
const optionalCondition = /\bif (?:you(?:['’]d| would) like|you want|you['’]re interested)\b/iu;

const supportedCounts = [
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty',
  'twenty one', 'twenty two', 'twenty three', 'twenty four',
];
const numberWord = String.raw`(?:${supportedCounts.slice(0, 21).join('|')}|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|trillion)`;
const countedCards = String.raw`(\d+|${numberWord}(?:[ \t‐‑-]+(?:and[ \t]+)?${numberWord})*)[ \t]+${cardName}`;
const countBeforeCards = new RegExp(String.raw`(?<![\p{L}\p{N}_.,/+\-‐‑−–—])${countedCards}`, 'giu');
const countedCardRequest = new RegExp(String.raw`^${countedCards}(?:\s*(?:[!?.]|$)|(?:\s*,\s*|\s+)(?:please|about|on|for|from)\b)`, 'iu');
const countRange = new RegExp(String.raw`(?:\d|\b${numberWord})\s*(?:[-−–—]|\bto|\bor)$`, 'iu');

export function requestedFlashcardCount(text: string): number | undefined {
  let requested: number | undefined;
  for (const match of text.matchAll(countBeforeCards)) {
    const before = text.slice(0, match.index).trimEnd();
    if (countRange.test(before)) return undefined;
    const value = match[1].toLowerCase();
    const count = /^\d+$/u.test(value) ? Number(value) : supportedCounts.indexOf(value.replace(/[ \t‐‑-]+/gu, ' '));
    if (count < 1 || count > 24 || (requested !== undefined && requested !== count)) return undefined;
    requested = count;
  }
  return requested;
}

/** A tutor's offer to make flashcards, or a promise that should accompany a real deck. */
export function flashcardOffer(text: string): 'offer' | 'delivery' | null {
  let hasOffer = false;
  for (const sentence of text.split(/(?<=[.!?])\s+|\n/u)) {
    if (delivery.test(sentence)) {
      if (!optionalCondition.test(sentence)) return 'delivery';
      hasOffer = true;
    }
    if (optionalOffer.test(sentence)) hasOffer = true;
  }
  return hasOffer ? 'offer' : null;
}

export function requestsFlashcards(text: string): boolean {
  const prompt = text.trim();
  if (/^(?:please\s+)?(?:do not|don['’]t|never|no more)\b/iu.test(prompt)) return false;
  return request.test(prompt) || cardRequest.test(prompt) || (countedCardRequest.test(prompt) && requestedFlashcardCount(prompt) !== undefined);
}

export function acceptsFlashcardOffer(text: string): boolean {
  return /^(?:(?:yes|yeah|yep|yup|sure|ok(?:ay)?|alright|sounds good|of course|please do|go ahead|do it|show me)(?:[,.!]?\s+(?:please|thanks|thank you|go ahead|do it|let['’]s do it))?|let['’]s do it|please)[.!?\s]*$/iu.test(text.trim());
}
