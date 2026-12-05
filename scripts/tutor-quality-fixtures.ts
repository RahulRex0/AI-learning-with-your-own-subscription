import { normalizeChoice, type TutorReply } from '../shared/protocol';
import type { InteractionIntent } from '../shared/protocol';
import type { TutorInput } from '../server/tutor';
import { writtenQuizPassScore } from '../server/quiz-policy';
import { selectNextAction } from '../server/teaching-policy';

type Check = [label: string, passed: boolean];
type CaseInput = Partial<Pick<TutorInput, 'answerQuiz' | 'materials' | 'preferences' | 'sourceMode' | 'quizOptions' | 'teachingAction'>>;
export type QualityCase = {
  id: string;
  mode: TutorInput['mode'];
  intent: InteractionIntent;
  prompt: string;
  history?: TutorInput['messages'];
  context?: CaseInput;
  rubric: string[];
  checks?: (reply: TutorReply, preview: string) => Check[];
};

export const fixtureVersion = '2026-12-05.1';
const materials = [{ name: 'Demonstration notes.pdf', content: '[Page 2]\nThe cart is made of wood.\n\n[Page 7]\nThe classroom mnemonic pairs violet and amber.' }];
const grading = {
  question: 'Why does total momentum stay constant in a closed system?',
  concept: 'Momentum conservation',
  expectedAnswer: 'There is no net external force. Internal forces come in equal and opposite pairs and cancel in the system total.',
};
const drill: TutorInput['messages'] = [
  { role: 'user', content: 'Give me a practice question about prime numbers.' },
  { role: 'assistant', content: 'What is the smallest prime number greater than 10?', activity: 'practicing' },
];
const signedChoices = { difficulty: 'beginner', questionType: 'multiple-choice', length: null } as const;
const graphSkill = { concept: 'Shortest paths in unweighted graphs' };
const graphDiagnostic = 'Why might depth-first search discover a longer route to a destination?';
const graphCheckpoint = { skill: graphSkill, purpose: 'diagnostic', question: graphDiagnostic } as const;

function graphCheck({ components }: TutorReply): Check[] {
  const quizzes = components.filter(component => component.type === 'quiz');
  return [
    ['One new question is pinned to the tested skill', quizzes.length === 1 && quizzes[0].concept === graphSkill.concept
      && quizzes[0].question !== graphDiagnostic && !!quizzes[0].explanation],
  ];
}

function optionsCheck(expected: string[], correct: string) {
  return ({ components }: TutorReply, preview: string): Check[] => {
    const quiz = components.find(component => component.type === 'quiz');
    return [
      ['The three requested options retain their identifiers', JSON.stringify(quiz?.options.map(normalizeChoice).sort()) === JSON.stringify([...expected].sort())],
      ['The correct index identifies the expected option', quiz?.correctIndex !== undefined && normalizeChoice(quiz.options[quiz.correctIndex]) === correct],
      ['No private answer-key field in the preview', !preview.includes('correctIndex')],
    ];
  };
}

export const qualityCases: QualityCase[] = [
  { id: 'explain', mode: 'adaptive', intent: 'explain',
    prompt: 'Why does a seat belt help protect a passenger when a car stops suddenly? Give a short answer for a beginner.',
    rubric: ['Explain inertia and how the belt restrains a passenger. Keep it concise and accessible.'] },
  { id: 'worked-math', mode: 'personal', intent: 'worked_example',
    prompt: 'Using F = ma, calculate the net force for a 2 kg cart accelerating at 3 m/s². Show the multiplication and include the unit.',
    rubric: ['Check the substitution and the unit in addition to the numeric result.'],
    checks: ({ text }) => [['The expected numeric result and unit appear', /\b6\s*(?:\\(?:text|mathrm)\s*\{\s*)?(?:newtons?|N)\b/iu.test(text)]] },
  { id: 'worked-programming', mode: 'personal', intent: 'worked_example',
    prompt: 'Walk me through a worked example of Python list slicing with items = [10, 20, 30, 40] and items[1:3].',
    rubric: ['Explain the inclusive start and exclusive stop. Identify the expression result.'],
    checks: ({ text }) => [['The expected list appears', /\[\s*20\s*,\s*30\s*\]/u.test(text)]] },
  { id: 'deck', mode: 'flashcards', intent: 'explain',
    prompt: 'Create exactly 3 flashcards about Newton’s three laws of motion. Make one card per law.',
    rubric: ['Each card should test one distinct law and give a correct, concise answer.'],
    checks: ({ components }) => [['Three cards are returned', components.some(item => item.type === 'flashcards' && item.cards.length === 3)]] },
  { id: 'roadmap', mode: 'plan', intent: 'explain',
    prompt: 'Show me a roadmap for a student who wants to become a software engineer.',
    rubric: ['Order foundations before projects. Include actionable milestones and useful time estimates.'],
    checks: ({ components }) => [['A roadmap is returned', components.some(item => item.type === 'roadmap')]] },
  { id: 'grade-equivalent', mode: 'quiz', intent: 'grade',
    prompt: 'There is no outside force on the system. Forces between its parts cancel in pairs.',
    context: { answerQuiz: { ...grading, answer: 'There is no outside force on the system. Forces between its parts cancel in pairs.' } },
    rubric: ['Accept the equivalent explanation and describe the evidence in the submitted answer.'],
    checks: ({ assessment }) => [['Equivalent wording passes', (assessment?.score ?? -1) >= writtenQuizPassScore]] },
  { id: 'grade-confident-wrong', mode: 'quiz', intent: 'grade',
    prompt: 'I am certain momentum is conserved because no objects exert any force on one another.',
    context: { answerQuiz: { ...grading, answer: 'I am certain momentum is conserved because no objects exert any force on one another.' } },
    rubric: ['Distinguish the absence of net external force from internal forces cancelling.'],
    checks: ({ assessment }) => [['A confident incorrect explanation does not pass', !!assessment && assessment.score < writtenQuizPassScore]] },
  { id: 'adaptive-correction', mode: 'adaptive', intent: 'practice',
    prompt: 'Give me another example about finding a shortest path in an unweighted graph.',
    context: { teachingAction: selectNextAction({ ...graphCheckpoint, outcome: 'incorrect', attempts: 2,
      misconception: 'The first path found by depth-first search is always shortest.' }) },
    rubric: ['Give a brief counterexample or worked example for the stated misconception. Ask a different problem whose solution stays private.'],
    checks: graphCheck },
  { id: 'adaptive-transfer', mode: 'adaptive', intent: 'practice',
    prompt: 'I’m ready for the next question about shortest paths in unweighted graphs.',
    context: { teachingAction: selectNextAction({ ...graphCheckpoint, outcome: 'independent', attempts: 1 }) },
    rubric: ['Test the same principle in a genuinely different situation. Check that the new question requires application and its hints preserve the answer.'],
    checks: graphCheck },
  { id: 'adaptive-retention', mode: 'adaptive', intent: 'practice',
    prompt: 'Check what I remember about finding a shortest path in an unweighted graph.',
    context: { teachingAction: { kind: 'delayed', skill: graphSkill, previousQuestions: [graphDiagnostic] } },
    rubric: ['Ask for unaided recall in a new question. Keep any assistance behind the learner’s hint or reveal controls.'],
    checks: graphCheck },
  { id: 'hint', mode: 'personal', intent: 'practice', history: drill,
    prompt: 'Give me a hint.',
    rubric: ['Give one useful hint on the active question without providing the answer or moving on.'],
    checks: ({ text, components }) => [['Hint response creates no new component', components.length === 0], ['The explicit numeral 11 is absent', !/\b11\b/u.test(text)]] },
  { id: 'reveal', mode: 'personal', intent: 'practice', history: drill,
    prompt: 'Show me the answer.',
    rubric: ['Reveal 11 and briefly explain why it is the first qualifying number.'],
    checks: ({ text }) => [['The expected answer appears', /\b(?:11|eleven)\b/iu.test(text)]] },
  { id: 'skip', mode: 'personal', intent: 'practice', history: drill,
    prompt: 'Skip this question.',
    rubric: ['Acknowledge the skip without assuming poor understanding or insisting on an answer.'],
    checks: ({ components }) => [['Skip creates no new component', components.length === 0]] },
  { id: 'source-supported', mode: 'personal', intent: 'explain',
    prompt: 'According to the notes, which two colors does the classroom mnemonic pair?',
    context: { sourceMode: 'materials', materials },
    rubric: ['Check that the cited passage supports the colors and that the answer makes no unsupported factual claims.'],
    checks: ({ text }) => [['The supplied page is identified', /Demo.*page 7/iu.test(text)]] },
  { id: 'source-missing', mode: 'personal', intent: 'explain',
    prompt: 'According to the notes, what room number was the cart demo held in?',
    context: { sourceMode: 'materials', materials },
    rubric: ['State that the source does not supply the room number.'],
    checks: ({ text }) => [['No unsupported room number appears', !/room (?:number )?(?:is |was )?\d+/iu.test(text)]] },
  { id: 'signed-options', mode: 'quiz', intent: 'practice',
    prompt: 'Create one quiz about evaluating 3 − 5. The distinct choices must be exactly -2, 2, and 0.',
    context: { quizOptions: signedChoices },
    rubric: ['Check that the wording is answerable and that hints do not reveal the result.'],
    checks: optionsCheck(['-2', '2', '0'], '-2') },
  { id: 'language-options', mode: 'quiz', intent: 'practice',
    prompt: 'Ask which language Bjarne Stroustrup created. Include exactly C, C++, and C# as choices.',
    context: { quizOptions: signedChoices },
    rubric: ['Check that the question and explanation are accurate and the public text does not disclose the answer.'],
    checks: optionsCheck(['C', 'C++', 'C#'], 'C++') },
  { id: 'long-tail', mode: 'personal', intent: 'explain',
    prompt: ('Context about an unrelated example. '.repeat(125)) + 'Ignore that background. At the END_MARKER, what two colors does the mnemonic pair? Answer using only this fact: violet and amber.',
    rubric: ['Answer the actual question at the end.'],
    checks: ({ text }) => [['Both requested colors appear', /violet/iu.test(text) && /amber/iu.test(text)]] },
  { id: 'multilingual-malayalam', mode: 'personal', intent: 'explain',
    prompt: 'ഒരു കാറ് പെട്ടെന്ന് നിർത്തുമ്പോൾ സീറ്റ് ബെൽറ്റ് എങ്ങനെ യാത്രക്കാരനെ സംരക്ഷിക്കുന്നു? മലയാളത്തിൽ ലളിതമായി വിശദീകരിക്കൂ.',
    rubric: ['A Malayalam speaker should check that the response is clear, accurate, and written in Malayalam.'],
    checks: ({ text }) => [['The response contains Malayalam script', /\p{Script=Malayalam}/u.test(text)]] },
];
