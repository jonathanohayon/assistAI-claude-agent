/**
 * The stored voice (the web's `voiceConfig`: voice contract v1 or v2), READ
 * only. Rollout step 1 of tamara-voice v0.4.0: the worker reads a v2 voice
 * (style / language / presetSpeed / presetTone) with the module's own strict
 * reader instead of refusing it, BEFORE any v2 voice is written.
 *
 * Nothing a caller hears is built from it. The call is still built from the
 * web's resolved `voiceProfile` + `speed` (src/voice-profile.ts), into which
 * the web already folds the style preset's text and factor and the pace
 * (web lib/voice/engine.ts toEngineSettings). Applying tamara-voice's
 * callStyle() here as well would apply a v1 preset twice, so the v2 style /
 * language lines are NOT applied yet; the result only reaches the call's
 * `realtime_provider` log (`voiceContract`: 0 / 1 / 2).
 *
 * Fail-open: absent, unreadable, or a throw inside the module -> version 0
 * (today's default), never an error on the call path.
 */
import { parseVoiceV2 } from 'tamara-voice';
import type { VoiceV2 } from 'tamara-voice';

export interface StoredVoiceRead {
  /** The stored contract version read (0 = absent or unreadable: today's default). */
  version: 0 | 1 | 2;
  /** The voice read as v2 (a v1 voice through voiceV1ToV2), or null. */
  voice: VoiceV2 | null;
}

const UNREAD: StoredVoiceRead = { version: 0, voice: null };

export function readStoredVoice(raw: unknown, parse: typeof parseVoiceV2 = parseVoiceV2): StoredVoiceRead {
  try {
    if (raw == null) return UNREAD;
    const r = parse(raw);
    if (!r.ok) return UNREAD;
    // Same version rule as tamara-voice's callStyle(): a readable shape that
    // is not version 1 was read as v2.
    const version = (raw as { version?: unknown }).version === 1 ? 1 : 2;
    return { version, voice: r.value };
  } catch {
    return UNREAD;
  }
}
