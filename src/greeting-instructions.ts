/**
 * What a realtime engine is told to open the call with, when the account has a
 * greeting (every engine but GPT-Live, whose greeting is seeded at session
 * start: src/gpt-live.ts gptLiveGreetingMessage).
 *
 * Two texts, chosen by the greeting itself:
 *  - it does not end with a question → the historical text, unchanged: say the
 *    greeting word for word, then go on with the persona's first step;
 *  - it ends with a question ("Comment puis-je vous aider ?") → say it word for
 *    word, then stop and listen. "Go on with your first step" would make the
 *    voice ask the caller the same thing twice.
 */

/** True when the greeting ends with "?", closing quotes, brackets and spaces set aside (the web's own rule: lib/opening-question.ts). */
export function endsWithQuestion(greeting: string): boolean {
  return greeting.replace(/["'»”’)\]\s]+$/u, '').endsWith('?');
}

const SAY_IT =
  "Commence ta première réponse en prononçant TEXTUELLEMENT, mot pour mot et dans la même langue, la phrase d'accueil ci-dessous (entre triple guillemets). Ne reformule pas, ne paraphrase pas cette phrase.";

const THEN_FIRST_STEP =
  'PUIS, dans la même réponse vocale (même tour, sans attendre que l\'interlocuteur parle), enchaîne directement avec la PREMIÈRE étape de ton persona/workflow — par exemple poser la question d\'ouverture (« comment puis-je vous aider », « quel est votre nom », etc.) si ton persona l\'exige. Reste fluide, comme un humain qui se présente et embraye sur sa première question naturellement.';

const THEN_LISTEN =
  "Cette phrase se termine déjà par la question d'ouverture : ne la repose pas et n'ajoute rien, ni autre question ni autre phrase. Arrête-toi là et écoute la réponse de l'interlocuteur. La suite de ton persona/workflow commence après sa réponse.";

export function greetingInstructionsText(greeting: string): string {
  return `${SAY_IT} ${endsWithQuestion(greeting) ? THEN_LISTEN : THEN_FIRST_STEP}\n\nPhrase d'accueil littérale :\n"""\n${greeting}\n"""`;
}
