// tamara-voice v0.4.1: the served speakingStyle is kept up to SPEAKING_STYLE_MAX
// (678 = the admin's 300 + 1 + the module's longest own text) instead of
// being cut at 300. Behavioural: the style goes through the same calls as
// agent.ts (resolveVoiceProfile(cfg.voiceProfile) -> profileInstructions) and
// the prompt's "- Style:" line is checked. Mock data only.
// Run with:  npx tsx tests/speaking-style-cap.test.ts
import assert from 'node:assert/strict';

import { SPEAKING_STYLE_MAX } from 'tamara-voice/engine';

import { profileInstructions, resolveVoiceProfile } from '../src/voice-profile.js';
import type { RealtimeProvider } from '../src/realtime-provider.js';

assert.equal(SPEAKING_STYLE_MAX, 678, 'the cap is 678');

const CTX = { model: 'gpt-realtime-2', speed: 1, primaryLanguage: 'fr', webhookMode: false };
const PROVIDERS: RealtimeProvider[] = ['openai', 'gemini', 'xai'];

// A style of `n` chars with a distinct last char, so a cut is visible.
const styleOf = (n: number) => `${'a'.repeat(n - 1)}Z`;
const styleLine = (raw: unknown, provider: RealtimeProvider) => {
  const text = profileInstructions(resolveVoiceProfile(raw), provider, CTX);
  const lines = text.split('\n').filter((l) => l.startsWith('- Style: '));
  assert.equal(lines.length, 1, 'one style line');
  return lines[0]!.slice('- Style: '.length);
};

for (const provider of PROVIDERS) {
  // 310 chars (a preset's text + a long admin text): reaches the prompt whole.
  const s310 = styleOf(310);
  assert.equal(styleLine({ speakingStyle: s310 }, provider), s310, `${provider}: 310 chars kept whole`);

  // Exactly the cap: kept whole.
  const s678 = styleOf(678);
  assert.equal(styleLine({ speakingStyle: s678 }, provider), s678, `${provider}: 678 chars kept whole`);

  // 700 chars: cut at 678.
  const s700 = styleOf(700);
  const line = styleLine({ speakingStyle: s700 }, provider);
  assert.equal(line.length, 678, `${provider}: 700 chars cut at 678`);
  assert.equal(line, s700.slice(0, 678), `${provider}: the first 678 chars`);

  // Up to 300 nothing changes (main's behaviour).
  const s300 = styleOf(300);
  assert.equal(styleLine({ speakingStyle: s300 }, provider), s300, `${provider}: 300 chars unchanged`);
}

// The resolved profile itself (what mapOpenAI / mapGemini / mapGrok receive).
assert.equal(resolveVoiceProfile({ speakingStyle: styleOf(310) }).speakingStyle.length, 310);
assert.equal(resolveVoiceProfile({ speakingStyle: styleOf(700) }).speakingStyle.length, 678);

console.log('ALL SPEAKING-STYLE CAP TESTS PASSED');
