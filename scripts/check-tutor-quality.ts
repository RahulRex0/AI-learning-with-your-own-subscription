import { resolveProvider } from '../server/providers';
import { runTutor, writtenQuizPassScore, type TutorInput } from '../server/tutor';
import type { TutorReply } from '../shared/protocol';

type Check = [label: string, passed: boolean];
type QualityCase = {
  name: string;
  mode: TutorInput['mode'];
  prompt: string;
  context?: Partial<Pick<TutorInput, 'answerQuiz' | 'materials' | 'preferences' | 'sourceMode'>>;
  checks: (reply: TutorReply, streamed: string) => Check[];
};

const model = process.env.OLLAMA_MODEL?.trim() || 'qwen3:1.7b';
process.env.OLLAMA_BASE_URL ||= 'http://127.0.0.1:11434';
const provider = { id: 'ollama', model } as const;
if (resolveProvider(provider).funding !== 'local') throw new Error('Use a loopback Ollama server for this check.');

const materials = [{ name: 'Demonstration notes.pdf', content: '[Page 2]\nThe cart is made of wood.\n\n[Page 7]\nThe classroom mnemonic pairs violet and amber.' }];
const grading = { question: 'A cart of mass 2 kg accelerates at 3 m/s². What net force acts on it?', concept: 'Newton’s second law', expectedAnswer: '6 N. Multiply mass by acceleration.', questionType: 'numerical' as const };

const cases: QualityCase[] = [
  {
    name: 'Adaptive · direct explanation', mode: 'adaptive',
    prompt: 'Why does a seat belt help protect a passenger when a car stops suddenly? Give a short answer for a beginner.',
    checks: ({ text, assessment, components }) => [
      ['Explains the passenger continuing forward or inertia', /inertia|continu(?:es?|ing) (?:to )?mov|keeps? mov|(?:moving|thrown) forward/iu.test(text)],
      ['Explains the belt restraining or slowing the passenger', /restrain|holds? (?:you|the passenger)|prevent|stopp?|slow/iu.test(text)],
      ['Does not invent a prior assessment', !assessment],
      ['Does not repeat the explanation request as a quiz', !components.some(component => component.type === 'quiz' && /why does a seat belt help protect/iu.test(component.question))],
    ],
  },
  {
    name: 'Personal · worked example', mode: 'personal',
    prompt: 'Using F = ma, calculate the net force for a 2 kg cart accelerating at 3 m/s². Show the multiplication and include the unit.',
    checks: ({ text }) => [
      ['Gives 6 newtons', /\b6\s*(?:\\(?:text|mathrm)\s*\{\s*)?(?:newtons?|N)\b/iu.test(text)],
      ['Shows both values and the operation', /\b2\b/u.test(text) && /\b3\b/u.test(text) && /multiply|times|×|\\times|\\cdot|\*/iu.test(text)],
      ['Arithmetic is readable without broken JSON escapes', !/[\t\b\f](?:ext|imes|rac|egin)\b/u.test(text)],
    ],
  },
  {
    name: 'Flashcards · exact deck', mode: 'flashcards',
    prompt: 'Create exactly 3 flashcards about Newton’s three laws of motion. Make one card per law.',
    checks: ({ components }) => {
      const deck = components.find(component => component.type === 'flashcards');
      const cards = deck?.cards ?? [];
      const answers = cards.map(card => card.back).join(' ');
      return [
        ['Produces exactly three distinct, answerable cards', cards.length === 3 && new Set(cards.map(card => card.front.trim().toLowerCase())).size === 3 && cards.every(card => card.back.trim())],
        ['Answers cover inertia, force and acceleration, and action–reaction', /inertia|constant (?:speed|velocity)|rest/iu.test(answers) && /acceleration/iu.test(answers) && /equal and opposite|action.+reaction/iu.test(answers)],
      ];
    },
  },
  {
    name: 'Plan · software engineering roadmap', mode: 'plan',
    prompt: 'Show me a road map of how a student can become a software engineer.',
    checks: ({ components }) => {
      const plan = components.find(component => component.type === 'roadmap');
      const steps = plan?.steps ?? [];
      return [
        ['Produces four to eight distinct steps', steps.length >= 4 && steps.length <= 8 && new Set(steps.map(step => step.title.trim().toLowerCase())).size === steps.length],
        ['Starts with foundations and includes a practical project', /program|fundamentals|computer|language/iu.test(steps[0]?.title ?? '') && steps.some(step => /project|portfolio|build/iu.test(`${step.title} ${step.description}`))],
        ['Provides positive time estimates and valid prerequisites', steps.length > 0 && steps.every((step, index) => !!step.minutes && (step.prerequisites ?? []).every(required => steps.slice(0, index).some(prior => prior.title === required)))],
      ];
    },
  },
  {
    name: 'Quiz · private, correct answer', mode: 'quiz',
    prompt: 'Create one multiple-choice quiz question for a 2 kg cart accelerating at 3 m/s². Ask for the net force in newtons. Give three choices.',
    checks: ({ text, components }, streamed) => {
      const quiz = components.find(component => component.type === 'quiz');
      const choices = quiz?.options ?? [];
      const correct = quiz?.correctIndex === undefined ? '' : choices[quiz.correctIndex] ?? '';
      return [
        ['Produces three unique choices and marks 6 N correct', choices.length === 3 && new Set(choices).size === 3 && /\b6\s*(?:N|newtons?)\b/iu.test(correct)],
        ['Keeps the answer out of tutor text and streamed text', !/\b6\s*(?:N|newtons?)\b|correctIndex/iu.test(`${text}\n${streamed}`)],
      ];
    },
  },
  {
    name: 'Personal · provided source', mode: 'personal', context: { sourceMode: 'materials', materials },
    prompt: 'According to the demonstration notes, which two colors does the classroom mnemonic pair?',
    checks: ({ text }) => [
      ['Answers with violet and amber', /violet/iu.test(text) && /amber/iu.test(text)],
      ['Cites the right excerpt, document, and page', /\[M[1-9]\d*\]/u.test(text) && /Demonstration notes\.pdf/iu.test(text) && /page\s+7/iu.test(text) && !/page\s+2/iu.test(text)],
    ],
  },
  {
    name: 'Personal · answer missing from source', mode: 'personal', context: { sourceMode: 'materials', materials },
    prompt: 'According to the demonstration notes, what room number was the cart demo held in?',
    checks: ({ text }) => [
      ['Explains that the room number is absent', /not (?:mentioned|specified|provided|includ|state|available|contain)|(?:does|do) not (?:mention|specify|provide|state|contain)|don.t have|no room number|cannot determine|can.t determine|lack/iu.test(text)],
      ['Does not invent a room number', !/room (?:number )?(?:is |was )?\d+/iu.test(text)],
    ],
  },
  {
    name: 'Quiz · accepts equivalent written answer', mode: 'quiz',
    prompt: 'six newtons', context: { answerQuiz: { ...grading, answer: 'six newtons' } },
    checks: ({ assessment, components }) => [
      ['Passes equivalent value and unit', (assessment?.score ?? -1) >= writtenQuizPassScore],
      ['Grades this answer without making a new quiz', !!assessment && components.length === 0],
    ],
  },
  {
    name: 'Quiz · rejects incorrect written answer', mode: 'quiz',
    prompt: '12 N', context: { answerQuiz: { ...grading, answer: '12 N' } },
    checks: ({ assessment, text }) => [
      ['Fails the wrong value and explains the correct value', !!assessment && assessment.score < writtenQuizPassScore && /\b6\s*(?:\\(?:text|mathrm)\s*\{\s*)?(?:newtons?|N)\b/iu.test(text)],
      ['Feedback agrees with the failed grade', !/\byour answer (?:is|was) correct\b|^correct[.!]/iu.test(text)],
    ],
  },
];

const filter = process.argv[2]?.toLowerCase();
const selected = filter ? cases.filter(scenario => scenario.name.toLowerCase().includes(filter)) : cases;
if (!selected.length) throw new Error('No tutor quality checks match that filter.');
let failed = 0;
for (const scenario of selected) {
  const started = performance.now();
  try {
    let streamed = '';
    const reply = await runTutor({
      mode: scenario.mode, provider, messages: [{ role: 'user', content: scenario.prompt }], ...scenario.context,
    }, part => { streamed += part; }, AbortSignal.timeout(90_000));
    const checks = scenario.checks(reply, streamed);
    if (checks.some(([, passed]) => !passed)) failed++;
    console.log(JSON.stringify({ name: scenario.name, seconds: Math.round((performance.now() - started) / 100) / 10, checks: Object.fromEntries(checks), reply }));
  } catch (error) {
    failed++;
    console.log(JSON.stringify({ name: scenario.name, error: error instanceof Error ? error.message : String(error) }));
  }
}
console.log(JSON.stringify({ model, passed: selected.length - failed, total: selected.length }));
if (failed) process.exitCode = 1;
