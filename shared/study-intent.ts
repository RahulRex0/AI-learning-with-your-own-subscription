export function requestsWalkthrough(content: string) {
  const request = content.trim().replaceAll('’', "'");
  return /^(?:please\s+)?(?:i\s+(?:don'?t|do not)\s+(?:know|remember)(?:\s+(?:how|where to start|what to do)\b|[.!?…\s]*$)|i(?:'m| am)\s+stuck\b|i\s+(?:can'?t|cannot)\s+figure\s+(?:it|this|that)\s+out\b|(?:show me\b|teach me (?:this|that|it|how to do (?:this|that|it))\b)[^\n.!?]*\bstep[- ]by[- ]step\b)/iu.test(request);
}

export function continuesStudyPlan(content: string) {
  return /^(?:please\s+)?(?:continue|keep going|next (?:step|lesson)|teach me (?:the )?next (?:step|lesson))[.!?\s]*$/iu.test(content.trim());
}
