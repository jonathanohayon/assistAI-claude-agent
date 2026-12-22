// What a realtime engine is told to open the call with (src/greeting-instructions.ts):
// a greeting that ends with a question is said, then she listens; any other one
// keeps the text of before, byte for byte. Mock greetings only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { endsWithQuestion, greetingInstructionsText } from '../src/greeting-instructions.js';

// The text agent.ts built before this module, copied as it was.
const before = (greeting: string) =>
  `Commence ta première réponse en prononçant TEXTUELLEMENT, mot pour mot et dans la même langue, la phrase d'accueil ci-dessous (entre triple guillemets). Ne reformule pas, ne paraphrase pas cette phrase. PUIS, dans la même réponse vocale (même tour, sans attendre que l'interlocuteur parle), enchaîne directement avec la PREMIÈRE étape de ton persona/workflow — par exemple poser la question d'ouverture (« comment puis-je vous aider », « quel est votre nom », etc.) si ton persona l'exige. Reste fluide, comme un humain qui se présente et embraye sur sa première question naturellement.\n\nPhrase d'accueil littérale :\n"""\n${greeting}\n"""`;

const NO_QUESTION = [
  'Bonjour, vous êtes chez Demo Salon.',
  'Bonjour !',
  'Une question ? Dites-moi tout.',
  'שלום, הגעתם לסלון דמו.',
  "Salue l'appelant brièvement et demande son prénom.",
];
const QUESTION = [
  'Bonjour, vous êtes chez Demo Salon, je suis Tamara, une intelligence artificielle. Comment puis-je vous aider ?',
  'שלום, אני בינה מלאכותית. איך אפשר לעזור?',
  "Hello, I'm an AI assistant. How can I help you?",
  '« Comment puis-je vous aider ? »',
  '"How can I help you?" ',
  'Bonjour (puis-je vous aider ?)',
];

for (const g of NO_QUESTION) {
  assert.equal(endsWithQuestion(g), false, g);
  assert.equal(greetingInstructionsText(g), before(g), `unchanged: ${g}`);
}
for (const g of QUESTION) {
  assert.equal(endsWithQuestion(g), true, g);
  const t = greetingInstructionsText(g);
  assert.ok(t.endsWith(`"""\n${g}\n"""`), 'the greeting itself, word for word');
  assert.match(t, /TEXTUELLEMENT, mot pour mot/);
  assert.match(t, /ne la repose pas/);
  assert.match(t, /Arrête-toi là et écoute/);
  assert.doesNotMatch(t, /enchaîne directement|PREMIÈRE étape|embraye/, 'never told to go on in the same turn');
}

// agent.ts builds the text here only (it starts the worker, so its source is read).
const src = readFileSync(new URL('../agent.ts', import.meta.url), 'utf8');
assert.match(src, /\? greetingInstructionsText\(customGreeting\)/);
assert.doesNotMatch(src, /enchaîne directement avec la PREMIÈRE étape/);
// The "no answer" text of a call answered only for the customer's agent.
assert.match(src, /takesNoMessage: customerAgentOnly\(cfg\),/);

console.log('ALL GREETING-INSTRUCTIONS TESTS PASSED');
