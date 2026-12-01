export const writtenQuizPassScore = 70;
export const rubricScores = { incorrect: 0, partial: 50, correct: 100 } as const;

export function completedQuizOutcome(score: number, usedSupport: boolean) {
  if (score >= writtenQuizPassScore) return usedSupport ? 'supported' : 'independent';
  return score >= 40 ? 'partial' : 'incorrect';
}

// A record is evidence of an assessed answer. Assistance lowers the weight of
// a successful answer, while a hint request, reveal, or skip creates no evidence.
export function quizMasteryScore(score: number, usedSupport: boolean) {
  if (score >= writtenQuizPassScore) return usedSupport ? 75 : 95;
  return score >= 40 ? 50 : 25;
}
