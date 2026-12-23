// What a customer's agent wrote → what the caller hears (src/spoken-answer.ts):
// technical text is a failed answer, markdown and web addresses are not read
// out, and a real answer is never refused nor altered. Mock data only.
import assert from 'node:assert/strict';

import { callAgentWebhook } from '../src/agent-webhook.js';
import { runClientAgentVoiceTurn } from '../src/brain-mode.js';
import { askClientAgent, buildClientAgentRequest } from '../src/client-agent.js';
import { isTechnicalText, toSpokenText } from '../src/spoken-answer.js';
import { createAgentPool } from '../src/net/agent-post.js';
import { depsWith, startServer } from './helpers/agent-test-server.js';

const TECHNICAL = [
  'undefined', 'null', 'NaN', '[object Object]', 'Votre commande [object Object] est prête.',
  '{}', '[]', '{"error":"db down"}', '{\n  "price": 12\n}', '[{"id":1}]', '["a","b"]',
  '{"error": "cut in the mid', '```json\n{"a":1}\n```',
  '<!DOCTYPE html><html><body>502 Bad Gateway</body></html>',
  '<html>\r\n<head><title>504 Gateway Time-out</title></head>\r\n</html>',
  '<title>Error</title>',
  "TypeError: Cannot read properties of undefined (reading 'price')\n    at getPrice (/app/src/price.js:12:7)",
  'Error: boom at run (/app/index.js:10:5) at node:internal/process/task_queues:95:5',
  'ReferenceError: price is not defined',
  'SyntaxError: Unexpected token < in JSON at position 0',
  'Traceback (most recent call last):\n  File "/app/main.py", line 3, in <module>',
  'java.lang.NullPointerException\n\tat com.shop.Main.run(Main.java:42)',
];
for (const t of TECHNICAL) assert.equal(isTechnicalText(t), true, `technical: ${t}`);

// Real answers: never refused, and said without a change.
const UNCHANGED = [
  "Error 404 is the name of our cocktail, it's 9 €.",
  'Error: 404, notre cocktail sans alcool, est à 9 €.',
  'SyntaxError, notre bière, coûte 6,50 €.',
  'Le code est {A12}, à taper sur le clavier.',
  '{Promo} 10 % cette semaine.',
  '[Important] Nous fermons à 18 h.',
  '[14, 15]',
  'null part ailleurs', 'Null.', 'None.', 'Undefined Studio est ouvert.', 'Non.', '12', '0', 'true',
  '<html> est une balise, nous l’enseignons le lundi.',
  'Le cours commence at 10:30:00.',
  'אנחנו פתוחים מ-9:00 עד 18:00, המחיר 120 ₪.',
  'Prix : 1 234,50 € ou $1,234.50 (-20 %).',
  '5*3 = 15', '5*3*2 font 30', '2**3**2', '4 * 5 * 6',
  'Nous enseignons C#, F# et C++.', '# 5', '#5 rue Mock',
  'La variable snake_case et le fichier __init__ ou _id.',
  'Écrivez à jean_paul_mock@example.com ou a.b-c@www.example.com.',
  'Appelez le +33 1 23 45 67 89 ou le 050-123-4567.',
  'Composez *123# puis *21*0123456789#, ou **61*0123456789**20#.',
  '- 5 °C au congélateur.', '> 18 ans uniquement', 'a < b et b > c',
  '1. Coupe 30 €\n2. Couleur 60 €', '12/12 à 14 h', 'Oui | non',
  'Taille 38_40 ou 42_44', '[voir la note] (page 3)',
];
for (const t of UNCHANGED) {
  assert.equal(isTechnicalText(t), false, `a real answer: ${t}`);
  assert.equal(toSpokenText(t), t, `unchanged: ${t}`);
}

const SPOKEN: Array<[string, string]> = [
  ['La coupe est à **30 €**.', 'La coupe est à 30 €.'],
  ['**Prix :** 12 €', 'Prix : 12 €'],
  ['***Ouvert*** *aujourd’hui* et __tous les jours__', 'Ouvert aujourd’hui et tous les jours'],
  ['המחיר הוא **120 ₪** ליום', 'המחיר הוא 120 ₪ ליום'],
  ['פתוח ב**יום ראשון**', 'פתוח ביום ראשון'],
  ['## Horaires\n\n- Lundi : 9 h\n- Mardi : 10 h', 'Horaires\nLundi : 9 h\nMardi : 10 h'],
  ['# Tarifs\n* Coupe 30 €\n• Barbe 15 €', 'Tarifs\nCoupe 30 €\nBarbe 15 €'],
  ['- 30 € la coupe\n- 15 € la barbe', '30 € la coupe\n15 € la barbe'],
  ['Voir [notre page](https://shop.example/a_(b)?t=1).', 'Voir notre page.'],
  ['[jean@example.com](mailto:jean@example.com)', 'jean@example.com'],
  // A number or an address hidden behind the words is said; shown already, it is not said twice.
  ['[Appelez-nous](tel:+15550100001)', 'Appelez-nous : +15550100001'],
  ['[Écrivez-nous](mailto:jean@example.com?subject=x)', 'Écrivez-nous : jean@example.com'],
  ['[(555) 010-0001](tel:+15550100001)', '(555) 010-0001'],
  ['![Photo du salon](https://shop.example/x.png)', 'Photo du salon'],
  ['Réservez sur https://www.shop.example/book?id=5&t=ab_c.', 'Réservez sur shop.example.'],
  ['www.shop.example/prix, ou <https://shop.example>', 'shop.example, ou shop.example'],
  ['**https://shop.example/a**', 'shop.example'],
  ['Le code est `C#12`.', 'Le code est C#12.'],
  ['| Soin | Prix |\n|---|---|\n| Coupe | 30 € |', 'Soin, Prix\nCoupe, 30 €'],
  ['Ouvert<br>Coupe <b>30 €</b>', 'Ouvert\nCoupe 30 €'],
  ['Bonjour\n\n---\n\nÀ bientôt', 'Bonjour\nÀ bientôt'],
];
for (const [written, said] of SPOKEN) assert.equal(toSpokenText(written), said, written);

// No slow pattern on the largest body the worker accepts (64 KB).
for (const unit of ['at ', '*a ', '[a', '<a ', '_a ', '{"a', '`', '**a', 'at /a:1']) {
  const started = Date.now();
  const long = unit.repeat(Math.ceil(65_536 / unit.length));
  isTechnicalText(long);
  toSpokenText(long);
  assert.ok(Date.now() - started < 500, `fast on repeated ${unit} (${Date.now() - started} ms)`);
}

// ── Wired on the three paths: lead tool / "voice" (askClientAgent) and the legacy webhook.
{
  const server = await startServer('ok');
  let answer = '';
  server.override = (_c, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ answer, reply: answer }));
    return true;
  };
  const pool = createAgentPool();
  const url = `https://agent.example.com:${server.port}/hook`;
  const quiet = console.log;
  console.log = () => {};
  const request = buildClientAgentRequest({ callId: 'c', turnId: 1, language: 'fr', question: 'q', callerSaid: 'q', history: [] });
  const legacy = () => callAgentWebhook({ url }, { roomName: 'r', turnId: 1, language: 'fr', transcript: 'q', history: [] }, depsWith(pool));

  answer = '**30 €**, voir https://shop.example/x';
  assert.equal((await askClientAgent({ url }, request, { deps: depsWith(pool) })).answer, '30 €, voir shop.example');
  assert.equal((await legacy()).reply, '30 €, voir shop.example');

  for (answer of ['{"error":"x"}', '[object Object]', '---']) {
    const r = await askClientAgent({ url }, request, { deps: depsWith(pool) });
    assert.deepEqual([r.answer, r.failure], [null, 'shape'], answer);
    const l = await legacy();
    assert.deepEqual([l.reply, l.failure], [null, 'shape'], answer);
  }

  // "voice": the caller hears the apology, never the technical text.
  answer = 'undefined';
  const said: string[] = [];
  const outcome = await runClientAgentVoiceTurn({
    endpoint: { url }, callId: 'c', turnId: 1, language: 'fr', callerSaid: 'q', history: [],
    speak: async (t) => void said.push(t),
    ask: (e, r, o) => askClientAgent(e, r, { ...o, deps: depsWith(pool) }),
  });
  console.log = quiet;
  assert.equal(outcome, 'shape');
  assert.equal(said.length, 1);
  assert.match(said[0]!, /je n'arrive pas à vérifier/);
  pool.destroy();
  await server.close();
}
console.log('spoken-answer: ok');
