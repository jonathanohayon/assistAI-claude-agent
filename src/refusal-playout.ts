/**
 * Plays raw PCM16 mono (24 kHz) into the room as the agent's audio, without
 * the AgentSession: its own AudioSource + local track, published, fed in
 * 20 ms frames, waited to the end of playout, then unpublished.
 *
 * Used by the provider-refusal message (src/refusal-message.ts): when the
 * realtime provider refused, the AgentSession is closing (or closed) and its
 * audio output with it. The room stays connected (the job only disconnects
 * at shutdown), so a plain track still reaches the caller.
 */
import {
  AudioSource,
  LocalAudioTrack,
  type Room,
  TrackPublishOptions,
  TrackSource,
} from '@livekit/rtc-node';

import { pcmToFrameStream } from './greeting-player.js';
import { PCM_SAMPLE_RATE } from './tts/types.js';

export async function playPcmInRoom(room: Room, pcm: Buffer, trackName = 'refusal-message'): Promise<void> {
  const participant = room.localParticipant;
  if (!participant) throw new Error('room not connected');
  const source = new AudioSource(PCM_SAMPLE_RATE, 1);
  const track = LocalAudioTrack.createAudioTrack(trackName, source);
  let sid: string | undefined;
  try {
    const publication = await participant.publishTrack(
      track,
      new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }),
    );
    sid = publication.sid;
    const reader = pcmToFrameStream(pcm, PCM_SAMPLE_RATE).getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      await source.captureFrame(value);
    }
    await source.waitForPlayout();
  } finally {
    if (sid) await participant.unpublishTrack(sid).catch(() => {});
    await source.close().catch(() => {});
  }
}
